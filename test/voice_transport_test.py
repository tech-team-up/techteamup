"""Voice subscription fallback regressions, without loading speech/GPU models.
Run with the voice virtualenv: python -m unittest discover -s test -p voice_transport_test.py
"""
import ast
import asyncio
import json
import re
import sys
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
import numpy as np
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'voice'))
import model_transport as model


def sse(*events):
    return ''.join('data: ' + json.dumps(e) + '\n\n' for e in events)


def answer(text='First question?', model_name='primary'):
    return sse({'type': 'message_start', 'message': {'usage': {'input_tokens': 12}}, 'model': model_name},
               {'type': 'content_block_delta', 'delta': {'type': 'text_delta', 'text': text}},
               {'type': 'message_delta', 'usage': {'output_tokens': 3}}, {'type': 'message_stop'})


def codex_answer(text='First question?'):
    return sse({'type': 'response.output_text.delta', 'delta': text},
               {'type': 'response.completed', 'response': {'status': 'completed', 'usage': {'input_tokens': 14, 'input_tokens_details': {'cached_tokens': 4}, 'output_tokens': 3}}})


def body():
    return {'model': 'primary', 'system': [{'type': 'text', 'text': "You are Claude Code, Anthropic's official CLI for Claude."}, {'type': 'text', 'text': 'Interview Alex using the real questions.'}], 'messages': [{'role': 'user', 'content': [{'type': 'text', 'text': 'Interview me please.'}]}], 'tools': [{'name': 'look_up_task', 'description': 'Read the task', 'input_schema': {'type': 'object', 'properties': {'query': {'type': 'string'}}}}]}


class TransportTests(unittest.IsolatedAsyncioTestCase):
    async def collect(self, handler, request=None):
        with patch.object(model, 'codex_headers', return_value={'authorization': 'Bearer test-subscription'}):
            async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
                return [d async for d in model.stream_reply(http, request or body(), lambda **kw: 'primary-subscription', log=lambda *a: None)]

    async def test_primary_stays_first_and_does_not_call_codex(self):
        seen=[]
        def handler(r):
            seen.append(r.url.host)
            return httpx.Response(200, text=answer())
        out=await self.collect(handler)
        self.assertEqual(seen, ['api.anthropic.com'])
        self.assertEqual(out[0]['provider'], 'anthropic')

    async def test_rate_limit_server_failure_and_network_use_codex(self):
        for status in (429, 500, 503, 'network'):
            with self.subTest(status=status):
                seen=[]
                def handler(r):
                    seen.append(r.url.host)
                    if r.url.host == 'api.anthropic.com':
                        if status == 'network':
                            raise httpx.ConnectError('down')
                        return httpx.Response(status, text='unavailable')
                    self.assertNotIn('max_output_tokens', json.loads(r.content))
                    self.assertFalse(json.loads(r.content)['store'])
                    return httpx.Response(200, text=codex_answer())
                out=await self.collect(handler)
                self.assertEqual(seen, ['api.anthropic.com','chatgpt.com'])
                self.assertEqual(out[0]['provider'], 'openai-codex')
                usage=next(d['usage'] for d in out if d['type']=='message_delta')
                self.assertEqual(usage['input_tokens'],10)
                self.assertEqual(usage['cache_read_input_tokens'],4)

    async def test_an_api_key_goes_as_x_api_key_without_the_login_line(self):
        # An install with no Claude login, given ANTHROPIC_API_KEY: the key goes as x-api-key (no
        # OAuth bearer or beta), and the login's identity line is left out of the instructions.
        seen=[]
        def handler(r):
            seen.append((r.url.host, dict(r.headers), json.loads(r.content)))
            return httpx.Response(200, text=answer())
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            out=[d async for d in model.stream_reply(http, body(), lambda **kw: {'api_key': 'sk-ant-api-test'}, log=lambda *a: None)]
        host, headers, sent = seen[0]
        self.assertEqual(host, 'api.anthropic.com')
        self.assertEqual(headers['x-api-key'], 'sk-ant-api-test')
        self.assertNotIn('authorization', headers)
        self.assertNotIn('anthropic-beta', headers)
        self.assertEqual([b['text'] for b in sent['system']], ['Interview Alex using the real questions.'])
        self.assertEqual(out[0]['provider'], 'anthropic')

    async def test_primary_401_rereads_token_once(self):
        seen=[]; tokens=[]
        def handler(r):
            seen.append(r.url.host)
            return httpx.Response(401) if len(seen)==1 else httpx.Response(200,text=answer())
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            out=[d async for d in model.stream_reply(http,body(),lambda **kw: tokens.append(kw['force']) or 'token')]
        self.assertEqual(tokens,[False,True]); self.assertEqual(len(seen),2)
        self.assertEqual(out[-1]['type'],'message_stop')

    async def test_missing_claude_credentials_fall_back(self):
        def fail(**kw):
            raise FileNotFoundError('no credential')
        with patch.object(model,'codex_headers',return_value={}):
            async with httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(200,text=codex_answer()))) as http:
                out=[d async for d in model.stream_reply(http,body(),fail,log=lambda *a:None)]
        self.assertEqual(out[0]['provider'],'openai-codex')

    async def test_partial_answer_is_not_replayed_on_fallback(self):
        seen=[]
        def handler(r):
            seen.append(r.url.host)
            return httpx.Response(200,text=sse({'type':'content_block_delta','delta':{'type':'text_delta','text':'Already speaking.'}}))
        with self.assertRaises(model.ModelUnavailable):
            await self.collect(handler)
        self.assertEqual(seen,['api.anthropic.com'])

    async def test_partial_tool_is_not_replayed(self):
        seen=[]
        def handler(r):
            seen.append(r.url.host)
            return httpx.Response(200,text=sse({'type':'content_block_start','content_block':{'type':'tool_use','id':'t1','name':'act_on_task'}}))
        with self.assertRaises(model.ModelUnavailable):
            await self.collect(handler)
        self.assertEqual(seen,['api.anthropic.com'])

    async def test_both_fail_surface_error_not_success(self):
        with self.assertRaisesRegex(model.ModelUnavailable,'Codex HTTP 429'):
            await self.collect(lambda r:httpx.Response(429,text='limited'))

    async def test_codex_stream_error_and_truncated_stream_are_not_success(self):
        for response in (sse({'type':'response.failed'}),sse({'type':'response.output_text.delta','delta':'Half'})):
            with self.subTest(response=response):
                def handler(r):
                    return httpx.Response(429) if r.url.host=='api.anthropic.com' else httpx.Response(200,text=response)
                with self.assertRaises(model.ModelUnavailable):
                    await self.collect(handler)

    async def test_cancelled_primary_never_falls_back(self):
        seen=[]
        async def handler(r):
            seen.append(r.url.host)
            raise asyncio.CancelledError()
        with self.assertRaises(asyncio.CancelledError):
            await self.collect(handler)
        self.assertEqual(seen,['api.anthropic.com'])

    async def test_codex_401_renews_with_login_owner_once(self):
        from unittest.mock import AsyncMock
        seen=[]
        def handler(r):
            seen.append(r.url.host)
            if r.url.host=='api.anthropic.com': return httpx.Response(429)
            return httpx.Response(401) if seen.count('chatgpt.com')==1 else httpx.Response(200,text=codex_answer())
        with patch.object(model,'refresh_codex',new_callable=AsyncMock) as renew:
            out=await self.collect(handler)
        renew.assert_awaited_once()
        self.assertEqual(seen,['api.anthropic.com','chatgpt.com','chatgpt.com'])
        self.assertEqual(out[-1]['type'],'message_stop')

    async def test_codex_401_does_not_loop_when_renewal_is_refused(self):
        from unittest.mock import AsyncMock
        with patch.object(model,'refresh_codex',new_callable=AsyncMock) as renew:
            with self.assertRaisesRegex(model.ModelUnavailable,'Codex HTTP 401'):
                await self.collect(lambda r:httpx.Response(429 if r.url.host=='api.anthropic.com' else 401))
        renew.assert_awaited_once()

    async def test_login_owner_refresh_starts_no_inference_and_cleans_up(self):
        from unittest.mock import AsyncMock
        class Proc:
            returncode=None
            def __init__(self):
                self.written=[]; self.stopped=False
                self.stdin=type('Input',(),{'write':lambda _,b:self.written.append(json.loads(b)),'drain':AsyncMock()})()
                self.stdout=type('Output',(),{'readline':AsyncMock(side_effect=[b'{"id":1,"result":{}}\n',b'{"id":2,"result":{"account":{"type":"chatgpt"}}}\n'])})()
            def terminate(self): self.stopped=True
            async def wait(self): self.returncode=0
        proc=Proc()
        with patch.object(asyncio,'create_subprocess_exec',new_callable=AsyncMock,return_value=proc) as spawn:
            await model.refresh_codex()
        self.assertEqual(spawn.call_args.args,('codex','app-server','--stdio'))
        self.assertEqual([x['method'] for x in proc.written],['initialize','initialized','account/read'])
        self.assertTrue(proc.written[-1]['params']['refreshToken'])
        self.assertTrue(proc.stopped)

    async def test_tool_call_and_result_roundtrip(self):
        call={'type':'function_call','call_id':'call_1','name':'look_up_task','arguments':'{"query":"journalist"}'}
        def handler(r):
            if r.url.host=='api.anthropic.com': return httpx.Response(429)
            return httpx.Response(200,text=sse({'type':'response.output_item.done','item':call},{'type':'response.completed','response':{'status':'completed'}}))
        out=await self.collect(handler)
        tool=next(d['content_block'] for d in out if d['type']=='content_block_start')
        self.assertEqual(tool,{'type':'tool_use','id':'call_1','name':'look_up_task'})
        self.assertEqual(next(d['delta']['partial_json'] for d in out if d['type']=='content_block_delta'),call['arguments'])
        b=body(); b['messages'] += [{'role':'assistant','content':[dict(tool,input={'query':'journalist'})]}, {'role':'user','content':[{'type':'tool_result','tool_use_id':'call_1','content':'Real questions here'}]}]
        converted=model.codex_body(b)
        self.assertEqual(converted['input'][-1],{'type':'function_call_output','call_id':'call_1','output':'Real questions here'})
        self.assertNotIn('Claude Code',converted['instructions'])
        self.assertEqual(converted['input'][-2]['call_id'],'call_1')

    def test_no_tools_on_the_fallback_either_when_the_turn_allows_none(self):
        # A relayed reply turn asks for no tools; the fallback keeps that.
        b=body(); b['tools']=[{'name':'act_on_task','description':'x','input_schema':{'type':'object'}}]
        self.assertEqual(model.codex_body(b)['tool_choice'],'auto')
        b['tool_choice']={'type':'none'}
        self.assertEqual(model.codex_body(b)['tool_choice'],'none')


class CallTests(unittest.IsolatedAsyncioTestCase):
    def make_call(self, transport):
        # Load the REAL Call implementation, without initialising GPU speech models.
        source=Path(__file__).resolve().parents[1]/'voice/server.py'
        tree=ast.parse(source.read_text())
        subset=ast.Module(body=[n for n in tree.body if isinstance(n,ast.ClassDef) and n.name=='Call'],type_ignores=[])
        env={'re':re,'asyncio':asyncio,'time':time,'json':json,'np':np,'MODEL':'primary','OWNER':'Alex','ASSISTANT':'Max','Vad':lambda:None,'KEEP_MSGS':40,'OUT_RATE':24000,'RESUME_S':300,'REFRESH_S':300,'IN_RATE':16000,'call_tools':lambda *a:body()['tools'],'stream_reply':model.stream_reply,'model_paid_by_key': lambda m: False, 'claude_token':lambda **kw:'test','system_prompt':lambda *a:body()['system'],'for_voice':lambda x:x.strip(),'log':lambda *a:None,'PROMPT':None,'SILENCE_MS':550,'STT_ENGINE':'local','ELEVEN':False,'DG_DOWN':{'until':0.0}}
        exec(compile(subset,str(source),'exec'),env)
        class WS:
            async def send(self,value): pass
        call=env['Call'](WS(),'SYS-TEST','1',httpx.AsyncClient(transport=httpx.MockTransport(transport)))
        self.addAsyncCleanup(call.http.aclose)
        self.lines=[]; self.audio=[]; self.messages=[]
        call.ctx='Interview'; call.earlier=''; call.unanswered='Interview me please.'
        call.line=lambda who,text,**kw:self.lines.append((who,text))
        call.log_when_played=lambda text:self.lines.append(('assistant',text))
        async def synth(text): yield b'\x01\x00'*240
        async def push(pcm): self.audio.append(pcm)
        async def send(obj): self.messages.append(obj)
        async def report(text): self.messages.append({'report':text})
        async def post(**kw): pass
        call.synth_stream=synth; call.push=push; call.send=send; call.report=report; call.post_usage=post
        return call

    async def test_real_call_rate_limit_gets_spoken_answer_then_continues(self):
        seen=[]
        def handler(r):
            seen.append(json.loads(r.content))
            return httpx.Response(429) if r.url.host=='api.anthropic.com' else httpx.Response(200,text=codex_answer('First question?'))
        call=self.make_call(handler)
        with patch.object(model,'codex_headers',return_value={}):
            await call.respond([{'type':'text','text':'Interview me please.'}],time.time())
            await call.respond([{'type':'text','text':'My answer is yes.'}],time.time())
        self.assertGreater(len(self.audio),0)
        self.assertFalse([m for m in self.messages if 'report' in m], self.messages)
        self.assertEqual(call.usage['turns'],2)
        self.assertEqual(call.usage['models'][model.CODEX_MODEL]['input'],20)
        self.assertEqual(call.unanswered,'')
        self.assertEqual(len(call.history),4)
        self.assertIn('First question?',json.dumps(seen[-1]['input']))
        self.assertIn('My answer is yes.',json.dumps(seen[-1]['input']))

    async def test_real_call_both_fail_speaks_notice_keeps_request_and_tool_result(self):
        call=self.make_call(lambda r:httpx.Response(429))
        call.tool_results=[{'type':'tool_result','tool_use_id':'pending','content':'Unspoken result'}]
        with patch.object(model,'codex_headers',return_value={}):
            await call.respond([{'type':'text','text':'Interview me please.'}],time.time(),note='Pending note')
        self.assertGreater(len(self.audio),0,'failure was spoken')
        self.assertIn('Your words are saved',self.lines[-1][1])
        self.assertEqual(call.unanswered,'Interview me please.')
        self.assertEqual(call.tool_results[0]['content'],'Unspoken result')
        self.assertEqual(await call.notes.get(),'Pending note')
        self.assertEqual(call.usage['turns'],0)
        self.assertEqual(call.history,[])


if __name__=='__main__': unittest.main()
