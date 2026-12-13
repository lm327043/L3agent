"""单元测试：工具层、Agent 循环、消息序列化、OpenAI 兼容提供方、流式输出、命令行。

全部离线运行，不访问网络。

    python -m unittest discover -s tests -v
"""

from __future__ import annotations

import contextlib
import io
import json
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

from l3agent import (
    Agent,
    AgentConfig,
    Message,
    MockProvider,
    Provider,
    ProviderResponse,
    Tool,
    ToolCall,
    ToolError,
    ToolRegistry,
    build_default_registry,
)
from l3agent.__main__ import main
from l3agent.providers import OpenAICompatProvider, ProviderError
from l3agent.tools import make_calculate, make_read_file


# --------------------------------------------------------------------------- #
# 测试用提供方
# --------------------------------------------------------------------------- #


class _AlwaysToolProvider(Provider):
    """永远请求工具，用来验证步数上限。"""

    name = "always-tool"

    def __init__(self) -> None:
        self.calls = 0

    def generate(self, messages, tools):
        self.calls += 1
        return ProviderResponse(
            tool_calls=[ToolCall(id=f"c{self.calls}", name="get_time", arguments={})]
        )


class _BadToolThenTextProvider(Provider):
    """先请求一个不存在的工具，拿到错误后再给最终回答。"""

    name = "bad-then-text"

    def __init__(self) -> None:
        self.seen: list[list[Message]] = []

    def generate(self, messages, tools):
        self.seen.append(list(messages))
        if messages[-1].role == "user":
            return ProviderResponse(
                tool_calls=[ToolCall(id="c1", name="nope", arguments={})]
            )
        return ProviderResponse(text="已收到工具错误")


class _FakeHTTPResponse:
    def __init__(self, body: str) -> None:
        self._body = body.encode("utf-8")

    def read(self) -> bytes:
        return self._body

    def __enter__(self) -> "_FakeHTTPResponse":
        return self

    def __exit__(self, *exc_info: object) -> bool:
        return False


class _FakeStreamResponse:
    """模拟流式响应：readinto() 每次只返回 read_size 字节，块边界会落在行中间。"""

    def __init__(self, body: bytes, read_size: int = 4096) -> None:
        self._body = body
        self._read_size = read_size
        self._pos = 0

    def readinto(self, buffer) -> int:
        chunk = self._body[self._pos : self._pos + min(len(buffer), self._read_size)]
        self._pos += len(chunk)
        buffer[: len(chunk)] = chunk
        return len(chunk)

    def __enter__(self) -> "_FakeStreamResponse":
        return self

    def __exit__(self, *exc_info: object) -> bool:
        return False


class _StreamingProvider(Provider):
    """真正流式的测试提供方：先请求工具，拿到结果后再分片产出文本。"""

    name = "streaming"

    def __init__(self) -> None:
        self.generate_calls = 0
        self.stream_calls = 0

    def generate(self, messages, tools):
        self.generate_calls += 1
        return ProviderResponse(text=f"工具 get_time 返回：{messages[-1].content}")

    def generate_stream(self, messages, tools):
        self.stream_calls += 1
        if messages[-1].role == "user":
            yield "稍等"
            return ProviderResponse(
                text="稍等",
                tool_calls=[ToolCall(id="c1", name="get_time", arguments={})],
            )
        text = f"工具 get_time 返回：{messages[-1].content}"
        for start in range(0, len(text), 5):
            yield text[start : start + 5]
        return ProviderResponse(text=text)


def _sse_body(*payloads: str, done: bool = True) -> bytes:
    """把若干 JSON 负载拼成 SSE 响应体。"""
    lines = [f"data: {payload}\r\n\r\n" for payload in payloads]
    if done:
        lines.append("data: [DONE]\r\n\r\n")
    return "".join(lines).encode("utf-8")


def _drain(stream):
    """取回流式生成器的全部增量与返回值。"""
    items = []
    while True:
        try:
            items.append(next(stream))
        except StopIteration as stop:
            return items, stop.value


# --------------------------------------------------------------------------- #
# 工具层
# --------------------------------------------------------------------------- #


class ToolRegistryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.registry = build_default_registry()

    def test_default_tools_registered(self) -> None:
        self.assertEqual(self.registry.names(), ["calculate", "get_time", "read_file"])
        specs = self.registry.specs()
        self.assertEqual(len(specs), 3)
        self.assertEqual(specs[0]["type"], "function")
        self.assertIn("parameters", specs[0]["function"])

    def test_duplicate_registration_raises(self) -> None:
        with self.assertRaises(ValueError):
            self.registry.register(make_calculate())

    def test_unknown_tool_raises_tool_error(self) -> None:
        with self.assertRaises(ToolError):
            self.registry.call("nope", {})

    def test_missing_required_argument(self) -> None:
        with self.assertRaises(ToolError) as ctx:
            self.registry.call("calculate", {})
        self.assertIn("缺少必填参数", str(ctx.exception))

    def test_unknown_argument_rejected(self) -> None:
        with self.assertRaises(ToolError) as ctx:
            self.registry.call("calculate", {"expression": "1+1", "extra": 1})
        self.assertIn("未知参数", str(ctx.exception))

    def test_handler_exception_becomes_tool_error(self) -> None:
        def boom() -> str:
            raise RuntimeError("kaboom")

        registry = ToolRegistry(
            [Tool(name="boom", description="", parameters={"type": "object"}, handler=boom)]
        )
        with self.assertRaises(ToolError) as ctx:
            registry.call("boom", {})
        self.assertIn("RuntimeError: kaboom", str(ctx.exception))

    def test_non_string_result_is_json_encoded(self) -> None:
        registry = ToolRegistry(
            [
                Tool(
                    name="obj",
                    description="",
                    parameters={"type": "object"},
                    handler=lambda: {"ok": True},
                )
            ]
        )
        self.assertEqual(registry.call("obj", {}), '{"ok": true}')


class BuiltinToolTests(unittest.TestCase):
    def setUp(self) -> None:
        self.registry = build_default_registry()

    def test_get_time_returns_iso_like_string(self) -> None:
        value = self.registry.call("get_time", {})
        self.assertRegex(value, r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}")

    def test_calculate_basic(self) -> None:
        self.assertEqual(self.registry.call("calculate", {"expression": "1 + 2 * 3"}), "1 + 2 * 3 = 7")

    def test_calculate_rejects_function_calls(self) -> None:
        with self.assertRaises(ToolError):
            self.registry.call("calculate", {"expression": "abs(-1)"})

    def test_calculate_rejects_huge_power(self) -> None:
        with self.assertRaises(ToolError) as ctx:
            self.registry.call("calculate", {"expression": "2 ** 100"})
        self.assertIn("幂运算规模过大", str(ctx.exception))

    def test_calculate_division_by_zero(self) -> None:
        with self.assertRaises(ToolError):
            self.registry.call("calculate", {"expression": "1 / 0"})

    def test_read_file_reads_inside_root(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "hello.txt").write_text("你好", encoding="utf-8")
            registry = ToolRegistry([make_read_file(root)])
            self.assertEqual(registry.call("read_file", {"path": "hello.txt"}), "你好")

    def test_read_file_rejects_path_escape(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "inside"
            root.mkdir()
            registry = ToolRegistry([make_read_file(root)])
            with self.assertRaises(ToolError) as ctx:
                registry.call("read_file", {"path": "../outside.txt"})
            self.assertIn("超出允许范围", str(ctx.exception))

    def test_read_file_rejects_missing_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            registry = ToolRegistry([make_read_file(Path(tmp))])
            with self.assertRaises(ToolError):
                registry.call("read_file", {"path": "nope.txt"})


# --------------------------------------------------------------------------- #
# Agent 循环
# --------------------------------------------------------------------------- #


class AgentLoopTests(unittest.TestCase):
    def _agent(self, provider: Provider | None = None, **config_kwargs) -> Agent:
        return Agent(
            provider=provider or MockProvider(),
            tools=build_default_registry(),
            config=AgentConfig(**config_kwargs),
        )

    def test_tool_loop_reaches_final_answer(self) -> None:
        result = self._agent().run("现在几点？")
        self.assertEqual(result.stopped_reason, "final")
        self.assertEqual(result.tool_names, ["get_time"])
        self.assertEqual(len(result.steps), 2)
        self.assertIn("工具 get_time 返回", result.text)

    def test_echo_when_no_rule_matches(self) -> None:
        result = self._agent().run("你好")
        self.assertEqual(result.stopped_reason, "final")
        self.assertEqual(result.tool_names, [])
        self.assertEqual(len(result.steps), 1)
        self.assertIn("[mock]", result.text)

    def test_calculate_rule_matches(self) -> None:
        result = self._agent().run("1 + 2 * 3 等于几？")
        self.assertEqual(result.tool_names, ["calculate"])
        self.assertIn("= 7", result.text)

    def test_read_file_rule_matches_without_space(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "a.txt").write_text("hi", encoding="utf-8")
            agent = Agent(
                provider=MockProvider(),
                tools=ToolRegistry([make_read_file(root)]),
            )
            result = agent.run("读取文件 a.txt")
            self.assertEqual(result.tool_names, ["read_file"])
            self.assertIn("hi", result.text)

    def test_max_steps_guard(self) -> None:
        provider = _AlwaysToolProvider()
        result = self._agent(provider, max_steps=3).run("随便")
        self.assertEqual(result.stopped_reason, "max_steps")
        self.assertEqual(len(result.steps), 3)
        self.assertEqual(provider.calls, 3)

    def test_tool_error_is_fed_back_to_model(self) -> None:
        provider = _BadToolThenTextProvider()
        result = self._agent(provider).run("试试")
        self.assertEqual(result.text, "已收到工具错误")
        self.assertEqual(result.stopped_reason, "final")
        tool_message = provider.seen[1][-1]
        self.assertEqual(tool_message.role, "tool")
        self.assertTrue(tool_message.content.startswith("ERROR:"))

    def test_history_is_kept_between_runs(self) -> None:
        agent = self._agent()
        agent.run("你好")
        first = len(agent.history)
        agent.run("现在几点？")
        self.assertGreater(len(agent.history), first)
        self.assertEqual(sum(1 for m in agent.history if m.role == "user"), 2)

    def test_reset_clears_history(self) -> None:
        agent = self._agent()
        agent.run("你好")
        agent.reset()
        self.assertEqual(agent.history, [])

    def test_keep_history_false(self) -> None:
        agent = self._agent(keep_history=False)
        agent.run("你好")
        self.assertEqual(agent.history, [])


# --------------------------------------------------------------------------- #
# Agent 流式循环
# --------------------------------------------------------------------------- #


class AgentStreamTests(unittest.TestCase):
    def _agent(self, provider: Provider | None = None, **config_kwargs) -> Agent:
        return Agent(
            provider=provider or MockProvider(),
            tools=build_default_registry(),
            config=AgentConfig(**config_kwargs),
        )

    def test_run_stream_emits_text_tool_and_final_events(self) -> None:
        provider = _StreamingProvider()
        events = list(self._agent(provider).run_stream("现在几点？"))

        self.assertEqual([event.type for event in events[:3]], ["text", "tool_call", "tool_result"])
        self.assertEqual(events[0].text, "稍等")
        self.assertEqual(events[1].tool_call.name, "get_time")
        self.assertEqual(events[2].tool_result[0], "get_time")
        self.assertEqual(events[-1].type, "final")

        result = events[-1].result
        self.assertEqual(provider.stream_calls, 2)
        self.assertEqual(provider.generate_calls, 0)
        # result.text 只取最后一步的文本；工具调用那一步的文本单独记在 steps[0] 里
        self.assertEqual("".join(event.text for event in events[3:-1]), result.text)
        self.assertEqual(result.stopped_reason, "final")
        self.assertEqual(result.tool_names, ["get_time"])
        self.assertEqual(len(result.steps), 2)
        self.assertEqual(result.steps[0].text, "稍等")

    def test_run_uses_generate_while_run_stream_uses_generate_stream(self) -> None:
        provider = _StreamingProvider()
        agent = self._agent(provider)
        self.assertIn("工具 get_time 返回", agent.run("现在几点？").text)
        self.assertEqual((provider.generate_calls, provider.stream_calls), (1, 0))

    def test_run_stream_matches_run(self) -> None:
        prompt = "1 + 2 * 3 等于几？"
        streamed = list(self._agent().run_stream(prompt))[-1].result
        direct = self._agent().run(prompt)
        self.assertEqual(streamed.text, direct.text)
        self.assertEqual(streamed.tool_names, direct.tool_names)
        self.assertEqual(streamed.stopped_reason, direct.stopped_reason)
        self.assertEqual(
            [message.to_wire() for message in streamed.messages],
            [message.to_wire() for message in direct.messages],
        )

    def test_run_stream_falls_back_to_generate(self) -> None:
        provider = _BadToolThenTextProvider()
        events = list(self._agent(provider).run_stream("试试"))
        self.assertEqual(
            [event.type for event in events],
            ["tool_call", "tool_result", "text", "final"],
        )
        self.assertTrue(events[1].tool_result[1].startswith("ERROR:"))
        self.assertEqual(events[2].text, "已收到工具错误")
        self.assertEqual(events[-1].result.text, "已收到工具错误")

    def test_run_stream_max_steps_guard(self) -> None:
        provider = _AlwaysToolProvider()
        events = list(self._agent(provider, max_steps=2).run_stream("随便"))
        self.assertEqual([event.type for event in events].count("tool_result"), 2)
        result = events[-1].result
        self.assertEqual(result.stopped_reason, "max_steps")
        self.assertEqual(len(result.steps), 2)

    def test_run_stream_keeps_history(self) -> None:
        agent = self._agent()
        list(agent.run_stream("你好"))
        first = len(agent.history)
        list(agent.run_stream("现在几点？"))
        self.assertGreater(len(agent.history), first)
        self.assertEqual(sum(1 for message in agent.history if message.role == "user"), 2)

    def test_run_stream_is_lazy(self) -> None:
        provider = _AlwaysToolProvider()
        stream = self._agent(provider).run_stream("随便")
        self.assertEqual(provider.calls, 0)
        next(stream)
        self.assertEqual(provider.calls, 1)

    def test_run_stream_requires_returned_response(self) -> None:
        class _ForgetfulProvider(Provider):
            def generate(self, messages, tools):
                return ProviderResponse(text="x")

            def generate_stream(self, messages, tools):
                yield "x"

        with self.assertRaises(TypeError):
            list(self._agent(_ForgetfulProvider()).run_stream("你好"))


# --------------------------------------------------------------------------- #
# 消息序列化
# --------------------------------------------------------------------------- #


class MessageWireTests(unittest.TestCase):
    def test_tool_message_carries_call_id(self) -> None:
        wire = Message(role="tool", content="ok", tool_call_id="c1", name="get_time").to_wire()
        self.assertEqual(wire["role"], "tool")
        self.assertEqual(wire["tool_call_id"], "c1")
        self.assertEqual(wire["name"], "get_time")

    def test_assistant_tool_calls_are_json_encoded(self) -> None:
        wire = Message(
            role="assistant",
            tool_calls=[ToolCall(id="c1", name="calculate", arguments={"expression": "1+1"})],
        ).to_wire()
        call = wire["tool_calls"][0]
        self.assertEqual(call["type"], "function")
        self.assertEqual(call["function"]["name"], "calculate")
        self.assertEqual(json.loads(call["function"]["arguments"]), {"expression": "1+1"})


# --------------------------------------------------------------------------- #
# OpenAI 兼容提供方
# --------------------------------------------------------------------------- #


class OpenAICompatProviderTests(unittest.TestCase):
    def test_build_payload_shape(self) -> None:
        provider = OpenAICompatProvider(base_url="http://localhost:8000/v1", api_key="", model="m")
        payload = provider.build_payload(
            [Message(role="user", content="hi")],
            [{"type": "function", "function": {"name": "get_time"}}],
        )
        self.assertEqual(payload["model"], "m")
        self.assertEqual(payload["messages"], [{"role": "user", "content": "hi"}])
        self.assertEqual(payload["tool_choice"], "auto")
        self.assertEqual(provider.endpoint, "http://localhost:8000/v1/chat/completions")

    def test_build_payload_omits_tools_when_empty(self) -> None:
        provider = OpenAICompatProvider(base_url="http://x/v1", api_key="", model="m")
        payload = provider.build_payload([Message(role="user", content="hi")], [])
        self.assertNotIn("tools", payload)
        self.assertNotIn("tool_choice", payload)

    def test_generate_sends_authorization_only_with_key(self) -> None:
        body = json.dumps({"choices": [{"message": {"content": "pong"}}]})
        captured: dict[str, object] = {}

        def fake_urlopen(request, timeout=None):
            captured["url"] = request.full_url
            captured["headers"] = dict(request.headers)
            captured["body"] = json.loads(request.data.decode("utf-8"))
            return _FakeHTTPResponse(body)

        with mock.patch(
            "l3agent.providers.openai_compat.urllib.request.urlopen", side_effect=fake_urlopen
        ):
            provider = OpenAICompatProvider(base_url="http://x/v1", api_key="secret", model="m")
            response = provider.generate([Message(role="user", content="ping")], [])

        self.assertEqual(response.text, "pong")
        self.assertEqual(captured["url"], "http://x/v1/chat/completions")
        headers = {k.lower(): v for k, v in captured["headers"].items()}  # type: ignore[union-attr]
        self.assertEqual(headers["authorization"], "Bearer secret")
        self.assertNotIn("secret", json.dumps(captured["body"]))

    def test_parse_response_with_tool_calls(self) -> None:
        body = json.dumps(
            {
                "choices": [
                    {
                        "message": {
                            "content": None,
                            "tool_calls": [
                                {
                                    "id": "c1",
                                    "type": "function",
                                    "function": {
                                        "name": "calculate",
                                        "arguments": '{"expression": "1+1"}',
                                    },
                                }
                            ],
                        }
                    }
                ]
            }
        )
        response = OpenAICompatProvider.parse_response(body)
        self.assertEqual(response.text, "")
        self.assertEqual(len(response.tool_calls), 1)
        self.assertEqual(response.tool_calls[0].name, "calculate")
        self.assertEqual(response.tool_calls[0].arguments, {"expression": "1+1"})

    def test_parse_response_tolerates_broken_arguments(self) -> None:
        body = json.dumps(
            {
                "choices": [
                    {
                        "message": {
                            "tool_calls": [
                                {"id": "c1", "function": {"name": "x", "arguments": "not-json"}}
                            ]
                        }
                    }
                ]
            }
        )
        response = OpenAICompatProvider.parse_response(body)
        self.assertEqual(response.tool_calls[0].arguments, {})

    def test_parse_response_rejects_unexpected_shape(self) -> None:
        with self.assertRaises(ProviderError):
            OpenAICompatProvider.parse_response('{"error": "nope"}')

    def _stream(self, body: bytes, read_size: int = 4096):
        """用假的流式响应跑一次 generate_stream，返回 (增量列表, 完整结果, 请求信息)。"""
        captured: dict[str, object] = {}

        def fake_urlopen(request, timeout=None):
            captured["headers"] = dict(request.headers)
            captured["body"] = json.loads(request.data.decode("utf-8"))
            return _FakeStreamResponse(body, read_size)

        with mock.patch(
            "l3agent.providers.openai_compat.urllib.request.urlopen", side_effect=fake_urlopen
        ):
            provider = OpenAICompatProvider(base_url="http://x/v1", api_key="", model="m")
            deltas, response = _drain(provider.generate_stream([Message(role="user", content="hi")], []))
        return deltas, response, captured

    def test_generate_stream_yields_text_deltas(self) -> None:
        body = _sse_body(
            json.dumps({"choices": [{"delta": {"role": "assistant"}}]}),
            json.dumps({"choices": [{"delta": {"content": "你"}}]}),
            json.dumps({"choices": [{"delta": {"content": "好"}}]}),
            json.dumps({"choices": [{"delta": {}, "finish_reason": "stop"}]}),
        )
        deltas, response, captured = self._stream(body, read_size=7)  # 块边界落在行中间
        self.assertEqual(deltas, ["你", "好"])
        self.assertEqual(response.text, "你好")
        self.assertEqual(response.tool_calls, [])
        self.assertEqual(response.raw["finish_reason"], "stop")
        self.assertTrue(captured["body"]["stream"])
        headers = {k.lower(): v for k, v in captured["headers"].items()}  # type: ignore[union-attr]
        self.assertEqual(headers["accept"], "text/event-stream")

    def test_generate_stream_assembles_tool_call_fragments(self) -> None:
        def fragment(**call: object) -> str:
            return json.dumps({"choices": [{"delta": {"tool_calls": [{"index": 0, **call}]}}]})

        body = _sse_body(
            fragment(id="c1", type="function", function={"name": "calculate", "arguments": ""}),
            fragment(function={"arguments": '{"expression":'}),
            fragment(function={"arguments": ' "1+1"}'}),
            json.dumps({"choices": [{"delta": {}, "finish_reason": "tool_calls"}]}),
        )
        deltas, response, _ = self._stream(body)
        self.assertEqual(deltas, [])
        self.assertEqual(response.tool_calls, [ToolCall(id="c1", name="calculate", arguments={"expression": "1+1"})])

    def test_generate_stream_tolerates_broken_tool_arguments(self) -> None:
        body = _sse_body(
            json.dumps(
                {
                    "choices": [
                        {"delta": {"tool_calls": [{"index": 0, "function": {"name": "x", "arguments": "not-json"}}]}}
                    ]
                }
            )
        )
        _, response, _ = self._stream(body)
        self.assertEqual(response.tool_calls, [ToolCall(id="call_0", name="x", arguments={})])

    def test_generate_stream_stops_at_done_and_keeps_usage(self) -> None:
        body = _sse_body(
            json.dumps({"choices": [{"delta": {"content": "a"}}]}),
            json.dumps({"choices": [], "usage": {"total_tokens": 9}}),
            done=True,
        ) + _sse_body(json.dumps({"choices": [{"delta": {"content": "after done"}}]}), done=False)
        deltas, response, _ = self._stream(body)
        self.assertEqual(deltas, ["a"])
        self.assertEqual(response.raw["usage"], {"total_tokens": 9})

    def test_generate_stream_ignores_comments_and_other_fields(self) -> None:
        body = (
            b": keep-alive\r\n\r\n"
            b"event: message\r\n"
            b'data: {"choices": [{"delta": {"content": "a"}}]}\r\n\r\n'
            b"id: 42\r\n"
        )
        deltas, response, _ = self._stream(body)
        self.assertEqual(deltas, ["a"])
        self.assertEqual(response.text, "a")

    def test_generate_stream_raises_on_error_chunk(self) -> None:
        body = _sse_body(
            json.dumps({"choices": [{"delta": {"content": "half"}}]}),
            json.dumps({"error": {"message": "backend exploded"}}),
        )
        with self.assertRaises(ProviderError) as ctx:
            self._stream(body)
        self.assertIn("backend exploded", str(ctx.exception))

    def test_generate_stream_raises_on_malformed_chunk(self) -> None:
        with self.assertRaises(ProviderError):
            self._stream(b"data: {not json}\r\n\r\n")

    def test_generate_stream_raises_on_empty_stream(self) -> None:
        with self.assertRaises(ProviderError):
            self._stream(b"data: [DONE]\r\n\r\n")

    def test_generate_stream_wraps_http_error(self) -> None:
        error = urllib.error.HTTPError(
            "http://x/v1/chat/completions", 500, "boom", {}, io.BytesIO(b'{"error": "nope"}')
        )
        with mock.patch("l3agent.providers.openai_compat.urllib.request.urlopen", side_effect=error):
            provider = OpenAICompatProvider(base_url="http://x/v1", api_key="secret", model="m")
            with self.assertRaises(ProviderError) as ctx:
                _drain(provider.generate_stream([Message(role="user", content="hi")], []))
        self.assertIn("HTTP 500", str(ctx.exception))
        self.assertNotIn("secret", str(ctx.exception))


# --------------------------------------------------------------------------- #
# 提供方流式接口
# --------------------------------------------------------------------------- #


class ProviderStreamTests(unittest.TestCase):
    def test_mock_stream_chunks_text(self) -> None:
        provider = MockProvider(stream_chunk_size=3)
        messages = [Message(role="user", content="你好")]
        text = provider.generate(messages, []).text
        deltas, response = _drain(provider.generate_stream(messages, []))
        self.assertEqual(deltas, [text[start : start + 3] for start in range(0, len(text), 3)])
        self.assertGreater(len(deltas), 1)
        self.assertEqual(response.text, text)

    def test_mock_stream_returns_tool_call_response(self) -> None:
        provider = MockProvider()
        deltas, response = _drain(provider.generate_stream([Message(role="user", content="现在几点？")], build_default_registry().specs()))
        self.assertEqual(deltas, [])
        self.assertEqual([call.name for call in response.tool_calls], ["get_time"])

    def test_default_stream_falls_back_to_generate(self) -> None:
        provider = _BadToolThenTextProvider()
        messages = [Message(role="tool", content="ok", tool_call_id="c1", name="nope")]
        expected = provider.generate(messages, [])
        deltas, response = _drain(provider.generate_stream(messages, []))
        self.assertEqual(deltas, [expected.text])
        self.assertEqual(response, expected)


# --------------------------------------------------------------------------- #
# 命令行
# --------------------------------------------------------------------------- #


class CliTests(unittest.TestCase):
    def test_stream_flag_prints_answer(self) -> None:
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            code = main(["--stream", "你好"])
        self.assertEqual(code, 0)
        self.assertEqual(buffer.getvalue(), "[mock] 没有匹配到可用工具，原样回声：你好\n")

    def test_trace_flag_prints_steps(self) -> None:
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            code = main(["--trace", "1 + 2 * 3 等于几？"])
        self.assertEqual(code, 0)
        self.assertIn("-> tool calculate({'expression': '1 + 2 * 3'})", buffer.getvalue())
        self.assertIn("[stopped: final]", buffer.getvalue())


if __name__ == "__main__":
    unittest.main()
