"""Calls on the paid providers, on the REAL Call class without models or network:
Deepgram Flux's turn events drive the turn (its words, no local typing up), Smart Turn's hold still
stops a mid-thought pause ending his turn, the voice's own echo is never a turn, a Deepgram failure
hands the turn to the local speech to text, and ElevenLabs failing lets the local voice say it.
Run with the voice virtualenv: python -m unittest discover -s test -p voice_flux_test.py
"""
import ast
import asyncio
import json
import re
import sys
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'voice'))
import model_transport as model

SOURCE = Path(__file__).resolve().parents[1] / 'voice/server.py'
TREE = ast.parse(SOURCE.read_text())


def take(*names):
    keep = []
    for n in TREE.body:
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and n.name in names:
            keep.append(n)
        elif isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id in names for t in n.targets):
            keep.append(n)
    return ast.Module(body=keep, type_ignores=[])


def sse(*events):
    return ''.join('data: ' + json.dumps(e) + '\n\n' for e in events)


def text_answer(text):
    return sse({'type': 'message_start', 'message': {'usage': {'input_tokens': 10}}},
               {'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'text', 'text': ''}},
               {'type': 'content_block_delta', 'delta': {'type': 'text_delta', 'text': text}},
               {'type': 'message_delta', 'usage': {'output_tokens': 4}}, {'type': 'message_stop'})


SPEECH = np.full(512, 0.1, dtype='float32')
QUIET = np.zeros(512, dtype='float32')


def flux(event, text=''):
    return {'type': 'TurnInfo', 'event': event, 'transcript': text}


class FluxTurnTests(unittest.IsolatedAsyncioTestCase):
    def make_call(self, answers, p_end=0.95, veto=True):
        self.typed = []

        def transcribe(audio, prompt=None):
            self.typed.append(len(audio))
            return 'Typed up locally.'
        env = {'re': re, 'asyncio': asyncio, 'time': time, 'json': json, 'np': np, 'MODEL': 'primary', 'OWNER': 'Alex', 'ASSISTANT': 'Max',
               'Vad': lambda: None, 'KEEP_MSGS': 40, 'OUT_RATE': 24000, 'RESUME_S': 300, 'REFRESH_S': 300, 'IN_RATE': 16000, 'call_tools': lambda *a: [],
               'stream_reply': model.stream_reply, 'model_paid_by_key': lambda m: False, 'claude_token': lambda **kw: 'test', 'system_prompt': lambda *a: [{'type': 'text', 'text': 'Be brief.'}],
               'for_voice': lambda x: x.strip(), 'log': lambda *a: None, 'PROMPT': None, 'SILENCE_MS': 550, 'MAX_TURN_S': 60, 'START_WINS': 3,
               'BARGE_WINS': 7, 'PRE_WINS': 16, 'WIN_S': 512 / 16000, 'stt_pool': ThreadPoolExecutor(1), 'vad_pool': ThreadPoolExecutor(1),
               'transcribe': transcribe, 'ENDPOINT': lambda audio: p_end, 'STT_ENGINE': 'deepgram', 'ELEVEN': False, 'TURN_VETO': veto}
        env['END_WINS'] = max(6, round(env['SILENCE_MS'] / 1000 / env['WIN_S']))
        exec(compile(take('SPEC_WINS', 'HOLD', 'FILLERS', 'JUNK', 'NOISE_WINS', 'VOICED_S', 'DG_SILENT_S', 'DG_DOWN', 'norm', 'Call'), str(SOURCE), 'exec'), env)
        replies = iter(answers)
        self.requests = []

        def handler(r):
            self.requests.append(json.loads(r.content))
            return httpx.Response(200, text=next(replies), headers={'content-type': 'text/event-stream'})

        class WS:
            async def send(self, value):
                pass
        call = env['Call'](WS(), 'SYS-TEST', '1', httpx.AsyncClient(transport=httpx.MockTransport(handler)))
        self.addAsyncCleanup(call.http.aclose)
        self.lines, self.audio, self.said = [], [], []
        call.ctx = 'A task'
        call.line = lambda who, text, **kw: self.lines.append((who, text))
        call.log_when_played = lambda text: self.lines.append(('assistant', text))

        async def synth(text):
            self.said.append(text)
            yield b'\x01\x00' * 240

        async def push(pcm):
            self.audio.append(pcm)

        async def nothing(*a, **kw):
            pass
        call.synth_stream = synth
        call.push = push
        call.send = nothing
        call.report = nothing
        call.post_usage = nothing
        call.state = nothing
        self.env = env
        return call

    async def feed(self, call, win, n):
        for _ in range(n):
            await call.window_dg(win, 0.9 if win is SPEECH else 0.0)
            await asyncio.sleep(0)

    async def settle(self):
        for _ in range(30):
            await asyncio.sleep(0.01)

    async def test_flux_words_are_answered_without_typing_up_locally(self):
        call = self.make_call([text_answer("It's ten past nine.")], p_end=0.95)
        await self.feed(call, SPEECH, 30)
        await call.turn_event(flux('StartOfTurn', 'What'))
        await self.feed(call, QUIET, 8)
        await call.turn_event(flux('EagerEndOfTurn', 'What time is it in London?'))
        self.assertIsNotNone(call.held, 'the work starts at the eager end of turn')
        await self.settle()
        self.assertEqual(self.audio, [], 'nothing is heard before Flux calls the turn over')
        self.assertEqual(self.lines, [])
        await self.feed(call, QUIET, 3)
        await call.turn_event(flux('EndOfTurn', 'What time is it in London?'))
        self.assertIsNone(call.held, 'a finished question is heard at once once Flux ends the turn')
        await call.reply
        self.assertTrue(self.audio)
        self.assertEqual(self.lines[0], ('owner', 'What time is it in London?'))
        self.assertEqual(self.typed, [], 'no local speech to text')
        self.assertEqual(len(self.requests), 1, 'the eager start was used, not a second request')

    async def test_mid_thought_end_of_turn_is_held_and_his_next_words_join_it(self):
        # Flux called "I was wondering what time it is." over at a comma pause (bench);
        # Smart Turn hears it as unfinished, so the reply waits for the long hold, he carries on, and
        # the two parts become one line and one answer.
        call = self.make_call([text_answer('Ignored.'), text_answer('Ten past nine, and yes, dark.')], p_end=0.02)
        await self.feed(call, SPEECH, 30)
        await call.turn_event(flux('StartOfTurn', 'I was'))
        await self.feed(call, QUIET, 10)
        await call.turn_event(flux('EndOfTurn', 'I was wondering what time it is.'))
        await self.settle()
        await self.feed(call, QUIET, 5)
        self.assertIsNotNone(call.held, 'held: the phrase sounded unfinished')
        self.assertEqual(self.audio, [])
        await self.feed(call, SPEECH, 4)  # he carries on
        self.assertIsNone(call.held)
        self.assertEqual(self.lines, [], 'the dropped work left no line')
        self.assertEqual(call.prefix, 'I was wondering what time it is.')
        await self.feed(call, SPEECH, 30)
        await call.turn_event(flux('StartOfTurn', 'and'))
        await self.feed(call, QUIET, 10)
        self.env['ENDPOINT'] = lambda audio: 0.95  # this one sounds finished
        await call.turn_event(flux('EndOfTurn', 'And whether it is already dark in Lisbon.'))
        await self.settle()
        await self.feed(call, QUIET, 1)
        await call.reply
        owner = [t for w, t in self.lines if w == 'owner']
        self.assertEqual(owner, ['I was wondering what time it is. And whether it is already dark in Lisbon.'])
        self.assertEqual(len(call.history), 2, 'one exchange, not two')

    async def test_without_the_veto_flux_alone_ends_the_turn(self):
        call = self.make_call([text_answer('Ten past nine.')], p_end=0.02, veto=False)
        await self.feed(call, SPEECH, 30)
        await self.feed(call, QUIET, 10)
        await call.turn_event(flux('EndOfTurn', 'I was wondering what time it is.'))
        self.assertIsNone(call.held)
        await call.reply
        self.assertTrue(self.audio)

    async def test_flux_words_with_no_speech_on_our_vad_are_the_voices_echo(self):
        call = self.make_call([text_answer('Should not be asked.')])
        await self.feed(call, QUIET, 30)
        await call.turn_event(flux('EagerEndOfTurn', 'Let me check.'))
        await call.turn_event(flux('EndOfTurn', 'Let me check.'))
        await self.settle()
        self.assertIsNone(call.held)
        self.assertEqual(self.requests, [], 'no phantom turn')
        self.assertEqual(self.lines, [])

    async def test_eager_start_he_talks_on_from_is_dropped(self):
        call = self.make_call([text_answer('Unheard.'), text_answer('Done.')], p_end=0.95)
        await self.feed(call, SPEECH, 20)
        await self.feed(call, QUIET, 8)
        await call.turn_event(flux('EagerEndOfTurn', 'Can you'))
        self.assertIsNotNone(call.held)
        await call.turn_event(flux('TurnResumed', 'Can you'))
        self.assertIsNone(call.held)
        self.assertEqual(call.prefix, '', 'Flux had not closed it: the same turn goes on')
        await self.feed(call, SPEECH, 20)
        await self.feed(call, QUIET, 8)
        await call.turn_event(flux('EndOfTurn', 'Can you pause the banner task?'))
        await self.settle()
        await self.feed(call, QUIET, 2)
        await call.reply
        self.assertEqual([t for w, t in self.lines if w == 'owner'], ['Can you pause the banner task?'])

    async def test_deepgram_failing_mid_turn_hands_the_turn_to_local_typing(self):
        call = self.make_call([text_answer('Done.')], p_end=0.95)
        await self.feed(call, SPEECH, 30)
        await call.stt_fallback('test')
        self.assertEqual(call.stt_mode, 'local')
        self.assertGreater(self.env['DG_DOWN']['until'], time.time(), 'new calls start on local hearing for a while')
        self.assertTrue(call.in_speech, 'what he has said so far is kept')
        for _ in range(6 + 9):
            await call.window(QUIET, 0.0)
            await asyncio.sleep(0)
        await call.reply
        self.assertTrue(self.typed, 'the local speech to text typed up the turn')
        self.assertGreater(self.typed[0], 30 * 512 - 1, 'including the speech before the failure')
        self.assertEqual(self.lines[0], ('owner', 'Typed up locally.'))
        self.env['DG_DOWN']['until'] = 0.0

    async def test_a_noise_flux_finds_no_words_in_leaves_the_call_listening(self):
        call = self.make_call([])
        await self.feed(call, SPEECH, 5)
        self.assertTrue(call.in_speech)
        await self.feed(call, QUIET, self.env['NOISE_WINS'])
        self.assertFalse(call.in_speech)


class ElevenLabsVoiceTests(unittest.IsolatedAsyncioTestCase):
    def make_call(self, eleven):
        self.local = []

        def speak(text):
            self.local.append(text)
            return b'\x02\x00' * 100
        env = {'re': re, 'asyncio': asyncio, 'time': time, 'json': json, 'np': np, 'MODEL': 'primary', 'OWNER': 'Alex', 'ASSISTANT': 'Max',
               'Vad': lambda: None, 'OUT_RATE': 24000, 'IN_RATE': 16000, 'log': lambda *a: None, 'PROMPT': None, 'STT_ENGINE': 'local',
               'ELEVEN': True, 'POCKET': None, 'TTS': 'kokoro', 'TTS_DEVICE': 'cpu', 'tts_pool': ThreadPoolExecutor(1), 'speak': speak,
               'el_level': lambda pcm: pcm, 'load_tts': lambda: ('kokoro', 'cpu'), 'SILENCE_MS': 550}
        exec(compile(take('DG_DOWN', 'Call'), str(SOURCE), 'exec'), env)

        class WS:
            async def send(self, value):
                pass
        call = env['Call'](WS(), 'SYS-TEST', '1', None)
        self.reports = []

        async def report(m):
            self.reports.append(m)
        call.report = report
        call.eleven = eleven
        return call

    async def collect(self, call, text):
        return [p async for p in call.synth_stream(text)]

    async def test_elevenlabs_is_the_voice_and_odd_bytes_are_carried(self):
        async def eleven(text):
            yield b'\x01\x00\x01'  # a piece ending mid-sample
            yield b'\x00\x01\x00'
        call = self.make_call(eleven)
        out = await self.collect(call, 'Hello Alex.')
        self.assertEqual(b''.join(out), b'\x01\x00\x01\x00\x01\x00')
        self.assertTrue(all(len(p) % 2 == 0 for p in out))
        self.assertEqual(self.local, [])
        self.assertEqual(call.usage['tts_chars'], len('Hello Alex.'))

    async def test_elevenlabs_failing_before_any_sound_lets_the_local_voice_say_it(self):
        async def eleven(text):
            raise RuntimeError('elevenlabs 503')
            yield b''
        call = self.make_call(eleven)
        out = await self.collect(call, 'Hello Alex.')
        self.assertEqual(self.local, ['Hello Alex.'])
        self.assertTrue(out)
        self.assertTrue(self.reports)
        await self.collect(call, 'Again.')
        self.assertGreater(call.el_down_until, time.time(), 'two failures: the local voice for a while')
        await self.collect(call, 'Third.')
        self.assertEqual(self.local, ['Hello Alex.', 'Again.', 'Third.'])


class KeytermTests(unittest.TestCase):
    def test_keyterms_are_names_vocabulary_and_short_titles(self):
        env = {'re': re, 'OWNER': 'Alex', 'ASSISTANT': 'Max', 'WORDS': 'Sample Co, Harbour Coffee; TechTeamUp'}
        exec(compile(take('keyterms', 'call_name'), str(SOURCE), 'exec'), env)
        k = env['keyterms']({'title': 'Banner reprint', 'overview': {'needs_you': [{'title': 'A very long title that is really a whole sentence about something'}]}})
        self.assertEqual(k[:5], ['Alex', 'Max', 'Sample Co', 'Harbour Coffee', 'TechTeamUp'])
        self.assertIn('Banner reprint', k)
        self.assertFalse(any('whole sentence' in t for t in k))


if __name__ == '__main__':
    unittest.main()
