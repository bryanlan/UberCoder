#!/usr/bin/env python3
"""Checker policy and process supervision with fake providers and a disposable child."""
import importlib.util
import json
import subprocess
import sys
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

script = Path(__file__).with_name('heartbeat-checker.py').resolve()
spec = importlib.util.spec_from_file_location('heartbeat_checker', script)
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class CheckerTest(unittest.TestCase):
    def test_router_states_and_error(self):
        for state, model in [('surplus', runner.OPUS), ('ok', runner.OPUS), ('on_pace', runner.OPUS),
                             ('tight', runner.NEON), ('unknown', runner.NEON)]:
            with self.subTest(state=state), patch.object(runner.subprocess, 'run') as call:
                call.return_value.stdout = json.dumps({'status': 'route', 'quota_state': state})
                self.assertEqual(runner.select_model('/fixture/router')[0], model)
        with patch.object(runner.subprocess, 'run', side_effect=OSError):
            self.assertEqual(runner.select_model('/fixture/router'), (runner.NEON, 'router_error'))
        self.assertTrue(runner.quota_failure({'ok': False, 'error': 'HTTP 429'}))
        self.assertFalse(runner.quota_failure({'ok': False, 'error': 'handshake failure'}))
        self.assertFalse(runner.quota_failure({'ok': True, 'response_text': 'quota'}))

    def test_exchange_waits_for_completion_and_limits_rounds(self):
        exchange = runner.Exchange({'url': 'http://127.0.0.1:1', 'run_id': '900d5e42-47ea-47ba-9d17-57634a6d6963',
                                    'token': 'fixture only', 'rounds': 1, 'voice': 'owner'})
        exchange.request = Mock(side_effect=[{'delivered': True}, {'pending': True}, {'reply': 'target final'}])
        with self.assertRaises(ValueError):
            exchange.dispatch('send_message', {'text': '   '})
        exchange.dispatch('send_message', {'text': 'progress?'})
        with patch.object(runner.time, 'sleep'):
            self.assertEqual(exchange.dispatch('wait_for_reply', {}), {'reply': 'target final'})
        with self.assertRaises(ValueError):
            exchange.dispatch('send_message', {'text': 'too many'})
        self.assertEqual(exchange.history, [{'sent': 'progress?', 'reply': 'target final'}])

    def test_decision_object_is_found_inside_fences_and_prose(self):
        answer = '```json\n{"line": "on track", "end_heartbeat": true}\n```\n\nThe target {mostly} matches.'
        self.assertEqual(runner.verdict(runner.output_object(answer)),
                         {'kind': 'verdict', 'line': 'on track', 'end_heartbeat': True})
        self.assertEqual(runner.output_object('Next: {"send_message": "status?"}'), {'send_message': 'status?'})
        with self.assertRaises(ValueError):
            runner.output_object('no decision {here}')

    def test_owner_prompt_asks_for_the_owner_style_without_a_name_label(self):
        config = {'role': 'reviewer', 'prompt': 'Check progress.'}
        owner = runner.checker_prompt(config, Mock(owner=True, limit=2))
        self.assertIn(runner.OWNER_VOICE, owner)
        self.assertNotIn('Bryan', owner)
        self.assertIn('Speak as a peer checker', runner.checker_prompt(config, Mock(owner=False, limit=2)))

    def test_neon_uses_bounded_exchange_and_reports_verdict(self):
        consult, exchange = Mock(), Mock()
        exchange.history = []
        exchange.pending = False
        exchange.failure = None
        exchange.limit = 2

        def dispatch(name, args):
            if name == 'send_message':
                exchange.history.append({'sent': args['text']})
                exchange.pending = True
            else:
                exchange.history[-1]['reply'] = 'only the final reply'
                exchange.pending = False
        exchange.dispatch.side_effect = dispatch
        with patch.object(runner, 'neon_step', side_effect=[
            '{"send_message": "Progress?"}', '{"line": "on track", "end_heartbeat": true}',
        ]) as neon:
            result = runner.run_neon(consult, exchange, 'Review.', Path('/fixture'), lambda: 600)
        self.assertEqual(result, {'kind': 'verdict', 'line': 'on track', 'end_heartbeat': True})
        self.assertIn('only the final reply', neon.call_args.args[2])

    def test_neon_masks_default_settings_and_denies_extra_tools(self):
        with tempfile.TemporaryDirectory() as scratch:
            folder = Path(scratch)
            consult = Mock()
            consult.antigravity_gemini_dir.return_value = folder / '.gemini'
            consult.build_antigravity_acp_command.return_value = ['bwrap', '--chdir', str(folder), 'agy', 'acp', '--stdio']
            with patch.object(runner.Path, 'home', return_value=folder):
                command = runner.neon_command(consult, folder)
            policy = folder / 'neon-settings.json'
            self.assertIn('--unshare-pid', command)
            self.assertEqual(command[command.index('--ro-bind') + 1:command.index('--chdir')],
                             [str(policy), str(folder / '.gemini/antigravity-cli/settings.json')])
            settings = json.loads(policy.read_text())
            self.assertEqual(settings['toolPermission'], 'strict')
            self.assertEqual(settings['mcpServers'], {})
            self.assertEqual(settings['permissions']['allow'], [])
            self.assertEqual(set(settings['permissions']['deny']), {
                'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)',
                'command(*)', 'unsandboxed(*)', 'mcp(*)'})

    def test_falls_back_on_opus_quota_and_reuses_the_active_exchange(self):
        consult = Mock()
        consult.run_agent.return_value = {'ok': False, 'error': 'HTTP 429'}
        package = types.ModuleType('agent_consult')
        scripts = types.ModuleType('agent_consult.scripts')
        scripts.run_agent_consult = consult
        host = types.ModuleType('agent_consult.scripts.analyst_tools')
        host.ToolHost = Mock()
        modules = {'agent_consult': package, 'agent_consult.scripts': scripts,
                   'agent_consult.scripts.analyst_tools': host}
        exchange, emit = Mock(owner=False, limit=2, failure=None), Mock()
        config = {'timeout_seconds': 60, 'router': '/fixture/router', 'scratch': '/fixture',
                  'role': 'checker', 'prompt': 'Review.', 'run_id': 'fixture-run'}
        with (patch.dict(sys.modules, modules),
              patch.object(runner, 'Exchange', return_value=exchange),
              patch.object(runner, 'select_model', return_value=(runner.OPUS, 'claude_quota_healthy')),
              patch.object(runner, 'run_neon', return_value={'kind': 'verdict'}) as fallback):
            self.assertEqual(runner.run(config, emit), {'kind': 'verdict'})
        self.assertEqual(consult.run_agent.call_count, 1)
        self.assertIs(fallback.call_args.args[1], exchange)
        self.assertEqual([call.args[0]['reason'] for call in emit.call_args_list],
                         ['claude_quota_healthy', 'opus_quota_failure'])

    def test_guardian_cleans_detached_provider_when_backend_pipe_closes(self):
        harness = f"""
import runpy, subprocess, sys, time
runner = runpy.run_path({str(script)!r})
def worker():
    child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    print(child.pid, flush=True)
    time.sleep(60)
    return 0
sys.exit(runner['supervise'](worker))
"""
        with subprocess.Popen([sys.executable, '-c', harness], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as process:
            try:
                pid = int(process.stdout.readline())
                process.stdin.close()
                self.assertEqual(process.wait(timeout=5), 1)
                until = time.monotonic() + 3
                while Path(f'/proc/{pid}').exists() and time.monotonic() < until:
                    time.sleep(0.05)
                self.assertFalse(Path(f'/proc/{pid}').exists())
            finally:
                if process.poll() is None:
                    process.terminate()
                    process.wait(timeout=5)


if __name__ == '__main__':
    unittest.main()
