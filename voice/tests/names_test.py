"""Several agents: a voice call speaks as the agent working its task. The app names that
agent in each call's context, and two calls at once may be with different agents, so the name is the
call's own, never a setting shared by every call in the service.
Run with the voice virtualenv: python -m unittest discover -s tests -p names_test.py
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server  # noqa: E402


class CallNames(unittest.TestCase):
    def test_each_call_names_its_own_agent(self):
        ivy = {'names': {'owner': 'Alex', 'assistant': 'Ivy'}, 'title': 'Homepage titles'}
        robin = {'names': {'owner': 'Alex', 'assistant': 'Robin'}, 'title': 'Sitemaps'}
        server.settings(ivy)
        server.settings(robin)  # a second call starting meanwhile
        self.assertEqual(server.call_name(ivy), 'Ivy')
        self.assertEqual(server.call_name(robin), 'Robin')
        self.assertEqual(server.call_name({}), server.ASSISTANT, 'no name given: the service default')
        blocks = server.system_prompt('Task: Homepage titles', '', 'Ivy')
        prompt = ''.join(b['text'] for b in blocks) if isinstance(blocks, list) else blocks
        self.assertIn('You are Ivy,', prompt)
        self.assertNotIn('Robin', prompt)
        tools = server.call_tools('Ivy')
        self.assertIn('the full Ivy', tools[0]['description'])
        self.assertIn('Ivy', server.keyterms(ivy))
        self.assertNotIn('Robin', server.keyterms(ivy))

    def test_a_ref_is_never_said(self):
        server.settings({'ref_keys': ['ABC2', '3E']})
        self.assertEqual(server.for_voice('Task ABC2-12, the trailer, is done (3E-4). So is SC-9.'), ', the trailer, is done. So is.')
        self.assertEqual(server.for_voice('Print the A4-2 sheet'), 'Print the A4-2 sheet', 'only a workspace here has refs')

    def test_no_shared_agent_name_left(self):
        src = (Path(__file__).resolve().parents[1] / 'server.py').read_text()
        self.assertNotIn('global OWNER, ASSISTANT', src)
        self.assertNotIn('ASSISTANT = n.get', src)


if __name__ == '__main__':
    unittest.main()
