"""The voice and transcription services' keys: both listen on loopback,
which other accounts on the host can reach too, so each request's key is compared in constant time
(hmac.compare_digest), never with == or !=, and an unset key refuses everything.
Run with the voice virtualenv: python -m unittest discover -s test -p voice_key_test.py
"""
import ast
import hmac
import unittest
from http import HTTPStatus
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VOICE = ROOT / 'voice/server.py'
TRANSCRIBE = ROOT / 'transcribe/server.py'


def plain_compares_with_token(path):
    """Lines where TOKEN takes part in an == or != comparison (directly or inside a string sum)."""
    bad = []
    for node in ast.walk(ast.parse(path.read_text())):
        if isinstance(node, ast.Compare) and any(isinstance(op, (ast.Eq, ast.NotEq)) for op in node.ops):
            names = {n.id for part in [node.left, *node.comparators] for n in ast.walk(part) if isinstance(n, ast.Name)}
            if 'TOKEN' in names:
                bad.append(node.lineno)
    return bad


class KeyTests(unittest.TestCase):
    def test_keys_are_compared_in_constant_time(self):
        self.assertEqual(plain_compares_with_token(VOICE), [], 'voice/server.py compares its key with == or !=')
        self.assertEqual(plain_compares_with_token(TRANSCRIBE), [], 'transcribe/server.py compares its key with == or !=')
        self.assertIn('compare_digest', VOICE.read_text())
        self.assertIn('compare_digest', TRANSCRIBE.read_text())

    def check_with(self, token):
        tree = ast.parse(VOICE.read_text())
        keep = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name in ('check', 'key_ok')]
        env = {'TOKEN': token, 'HTTPStatus': HTTPStatus, 'hmac': hmac, 'json': __import__('json'), 'STT_MODEL': '', 'STT_DEVICE': '', 'TTS_DEVICE': '', 'MODEL': '', 'CODEX_MODEL': ''}
        exec(compile(ast.Module(body=keep, type_ignores=[]), str(VOICE), 'exec'), env)
        return env['check']

    def test_the_voice_socket_needs_the_key(self):
        class Conn:
            def respond(self, status, body):
                return status

        class Req:
            def __init__(self, key, path='/call?ref=SYS-1&call=1'):
                self.path = path
                self.headers = {'X-Voice-Token': key} if key is not None else {}
        check = self.check_with('k' * 64)
        self.assertIsNone(check(Conn(), Req('k' * 64)))
        for wrong in (None, '', 'k' * 63, 'k' * 65, 'j' * 64):
            self.assertEqual(check(Conn(), Req(wrong)), HTTPStatus.UNAUTHORIZED, repr(wrong))
        unset = self.check_with('')
        self.assertEqual(unset(Conn(), Req('')), HTTPStatus.UNAUTHORIZED)


if __name__ == '__main__':
    unittest.main()
