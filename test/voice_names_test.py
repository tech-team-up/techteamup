"""Several agents (SYS-1355): a voice call speaks as the agent working its task. The app names that
agent in each call's context, and two calls at once may be with different agents, so the name is the
call's own, never a setting shared by every call in the service.
Run with the voice virtualenv: python -m unittest discover -s test -p voice_names_test.py
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'voice'))
import server  # noqa: E402


class CallNames(unittest.TestCase):
    def test_each_call_names_its_own_agent(self):
        cody = {'names': {'owner': 'Tom', 'assistant': 'Cody'}, 'title': 'Homepage titles'}
        alfred = {'names': {'owner': 'Tom', 'assistant': 'Alfred'}, 'title': 'Sitemaps'}
        server.settings(cody)
        server.settings(alfred)  # a second call starting meanwhile
        self.assertEqual(server.call_name(cody), 'Cody')
        self.assertEqual(server.call_name(alfred), 'Alfred')
        self.assertEqual(server.call_name({}), server.ASSISTANT, 'no name given: the service default')
        blocks = server.system_prompt('Task: Homepage titles', '', 'Cody')
        prompt = ''.join(b['text'] for b in blocks) if isinstance(blocks, list) else blocks
        self.assertIn('You are Cody,', prompt)
        self.assertNotIn('Alfred', prompt)
        tools = server.call_tools('Cody')
        self.assertIn('the full Cody', tools[0]['description'])
        self.assertIn('Cody', server.keyterms(cody))
        self.assertNotIn('Alfred', server.keyterms(cody))

    def test_no_shared_agent_name_left(self):
        src = (Path(__file__).resolve().parents[1] / 'voice/server.py').read_text()
        self.assertNotIn('global OWNER, ASSISTANT', src)
        self.assertNotIn('ASSISTANT = n.get', src)


if __name__ == '__main__':
    unittest.main()
