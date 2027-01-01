# Too Many Fish LLM Gateway

Standalone multi-provider LLM gateway for Too Many Fish. It accepts Too Many Fish's canonical chat request, calls any supported provider, and emits one canonical event stream regardless of the provider's native protocol.

The provider catalog is generated from `https://models.dev/api.json` — the same catalog OpenCode/OpenChamber use — and contains **326 providers**. Protocol adapters normalize the provider-specific wire formats; everything else uses the OpenAI-compatible adapter.

## Optional HTTP service

Too Many Fish itself uses this package as an in-process library: it reads the model config, resolves the task route and calls the provider directly. No gateway process or port is required for normal Too Many Fish use.

The HTTP service is optional, for external clients or manual testing:

```bash
cd llm-gateway
npm start
# tmf-llm-gateway listening on http://127.0.0.1:8790
```

Or use the CLI directly:

```bash
node bin/tmf-llm-gateway.js providers
node bin/tmf-llm-gateway.js providers anthropic
node bin/tmf-llm-gateway.js models
node bin/tmf-llm-gateway.js chat \
  --task chat \
  --message "Say hello"
```

Set keys with provider environment variables (for example `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`) or pass `apiKey` in the request.

## Model exposure and task routing

Too Many Fish follows the model/provider selected in its Provider configuration. Before each request it rewrites `<dataDir>/llm.json` (override with `TMF_LLM_CONFIG`) to expose exactly the active model and route every task to it. The standalone HTTP service reads `llm-gateway/config.json`, falling back to `config.example.json`, and supports the generic multi-model format below. A model is exposed when it has an `id`, `label`, `provider` and `model`. Example:

```json
{
  "models": [
    {
      "id": "deepseek-v4.1-flash",
      "label": "DeepSeek V4.1 Flash",
      "description": "Active model exposed by Too Many Fish",
      "provider": "opencode-go",
      "model": "deepseek-v4.1-flash",
      "apiKeyFromRequest": true,
      "tasks": ["chat", "assistant", "architect", "researcher", "programmer", "tester"]
    }
  ],
  "routes": {
    "chat": "deepseek-v4.1-flash",
    "assistant": "deepseek-v4.1-flash",
    "architect": "deepseek-v4.1-flash",
    "researcher": "deepseek-v4.1-flash",
    "programmer": "deepseek-v4.1-flash",
    "tester": "deepseek-v4.1-flash"
  },
  "defaultModel": "deepseek-v4.1-flash"
}
```

Task names are `chat`, `assistant`, `architect`, `researcher`, `programmer` and `tester`. Too Many Fish sends the task name matching the active agent; its generated config maps every task to the active model. A request with an explicit `model` alias overrides the task route in the generic gateway.

`apiKeyFromRequest` lets the gateway use the `apiKey` sent by Too Many Fish. OpenCode and OpenCode Go models always accept the request key. Other providers read their own environment variables (for example `OPENROUTER_API_KEY`) unless the model opts in.

Too Many Fish's Settings panel shows the active provider/model, lets the user choose reasoning effort and update the OpenCode Go API key, and manages versioned Skills. Provider connections and models are read from `<dataDir>/provider.json`.

```bash
node bin/tmf-llm-gateway.js models
node bin/tmf-llm-gateway.js chat --task programmer --message "Review this diff"
```

## HTTP API

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Health, catalog size and catalog source |
| `GET` | `/v1/providers?q=` | Full provider catalog with protocol and env names |
| `GET` | `/v1/models` | Exposed models, task routes and default model |
| `GET` | `/v1/models?provider=deepseek` | Proxy the provider's model list when it exposes one |
| `GET` | `/v1/config` | Exposed models, task routes and default model |
| `PUT` | `/v1/config` | Replace exposed models and task routes |
| `POST` | `/v1/chat` | Canonical Too Many Fish request, SSE stream of Too Many Fish events |
| `POST` | `/v1/chat/complete` | Same request, returns the final message as JSON |

### Too Many Fish canonical request

```json
{
  "model": "deepseek-v4.1-flash",
  "task": "programmer",
  "provider": "openrouter",
  "apiKey": "optional; otherwise use the provider env var",
  "sessionId": "optional stable session id; OpenCode Go uses x-opencode-session",
  "baseURL": "optional override",
  "protocol": "optional force: openai-chat | openai-responses | anthropic-messages | gemini | cohere-chat | azure-openai | bedrock-converse",
  "messages": [
    { "role": "system", "content": "You are Too Many Fish." },
    { "role": "user", "content": "Inspect the project" },
    {
      "role": "assistant",
      "content": "I will read it.",
      "reasoning": "The user wants a repository inspection.",
      "toolCalls": [
        { "id": "call_1", "name": "read", "arguments": { "path": "README.md" } }
      ]
    },
    { "role": "tool", "toolCallId": "call_1", "name": "read", "content": "# Project" }
  ],
  "tools": [
    {
      "name": "read",
      "description": "Read a file",
      "parameters": {
        "type": "object",
        "properties": { "path": { "type": "string" } },
        "required": ["path"]
      }
    }
  ],
  "toolChoice": "auto",
  "temperature": 0.2,
  "maxTokens": 8192,
  "reasoningEffort": "high",
  "stream": true
}
```

### Too Many Fish canonical events

`POST /v1/chat` returns SSE frames:

```text
event: start
data: {"type":"start","provider":"deepseek","model":"deepseek-chat","at":"..."}

event: text.delta
data: {"type":"text.delta","text":"Hello"}

event: reasoning.delta
data: {"type":"reasoning.delta","text":"Thinking..."}

event: tool_call.start
data: {"type":"tool_call.start","index":0,"id":"call_1","name":"read"}

event: tool_call.delta
data: {"type":"tool_call.delta","index":0,"argumentsDelta":"{\"path\":"}

event: tool_call.end
data: {"type":"tool_call.end","index":0,"id":"call_1","name":"read","arguments":"{\"path\":\"README.md\"}"}

event: usage
data: {"type":"usage","usage":{"inputTokens":10,"outputTokens":5,"totalTokens":15,"cachedInputTokens":0,"reasoningTokens":0}}

event: done
data: {"type":"done","message":{"role":"assistant","content":"Hello","reasoning":"","toolCalls":[]},"finishReason":"stop","usage":{...}}

data: [DONE]
```

Errors are emitted as `event: error` with `{ code, message, status, details }`.

## Protocols

| Protocol | Providers / notes |
| --- | --- |
| `openai-chat` | OpenAI-compatible providers: DeepSeek, OpenRouter, Groq, Cerebras, xAI, Together, DeepInfra, Fireworks, Baseten, DigitalOcean, Alibaba, Moonshot, Z.AI, MiniMax, Mistral, Venice, OpenCode, OpenCode Go, Vercel, Cloudflare, most gateways and local servers |
| `openai-responses` | OpenAI, and providers exposing the Responses API |
| `anthropic-messages` | Anthropic, MiniMax Anthropic mode, Moonshot Anthropic mode, Vertex Anthropic mode |
| `gemini` | Google AI Studio and Google Vertex |
| `cohere-chat` | Cohere v2 |
| `azure-openai` | Azure OpenAI deployments (`baseURL` + `apiVersion` + `deployment`) |
| `bedrock-converse` | Amazon Bedrock Converse streaming with AWS SigV4 |

The catalog also contains media-only providers from models.dev; the chat gateway is for text/tool models. Providers without a known default endpoint accept a custom `baseURL`, so Ollama, LM Studio, LiteLLM, vLLM, campus gateways and private OpenAI-compatible servers work without code changes.

### Provider-specific setup

- **OpenAI / OpenCode Go**: `OPENAI_API_KEY` / `OPENCODE_API_KEY`
- **Anthropic**: `ANTHROPIC_API_KEY` (sent as `x-api-key`)
- **Google AI Studio**: `GOOGLE_GENERATIVE_AI_API_KEY` (sent as `x-goog-api-key`)
- **Google Vertex**: `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`, and `GOOGLE_ACCESS_TOKEN` or `apiKey`
- **Amazon Bedrock**: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, optional `AWS_SESSION_TOKEN`, `AWS_REGION`
- **Azure**: `baseURL` of the Azure resource, `apiKey`, optional `apiVersion` and `deployment`
- **GitHub Copilot**: `GITHUB_COPILOT_TOKEN` or `apiKey`; Copilot headers are added automatically
- **Custom / local**: pass `provider: "custom"`, `baseURL`, `protocol: "openai-chat"`, and optionally `apiKey`

## Too Many Fish integration

The gateway is independent of the Too Many Fish Electron app. Too Many Fish can call the HTTP API directly or use the bundled client:

```js
const { streamTmfChat } = require('./llm-gateway/src/client');

await streamTmfChat({
  endpoint: 'http://127.0.0.1:8790',
  request: {
    provider: 'deepseek',
    model: 'deepseek-chat',
    messages: [{ role: 'user', content: 'Hello' }],
  },
  onEvent(event) {
    if (event.type === 'text.delta') process.stdout.write(event.text);
  },
});
```

Or embed the gateway in-process:

```js
const { createGateway } = require('./llm-gateway');

const gateway = createGateway();
for await (const event of gateway.stream({
  provider: 'openai',
  model: 'gpt-5',
  messages: [{ role: 'user', content: 'Hello' }],
})) {
  console.log(event);
}
```

## Layout

```text
llm-gateway/
  bin/tmf-llm-gateway.js      CLI: serve / providers / chat
  src/catalog.js              models.dev provider catalog + protocol resolution
  src/providers.json          generated provider catalog (326 providers)
  src/gateway.js              routing, auth, URL building, event queue
  src/events.js               Too Many Fish canonical events and usage normalization
  src/transport.js            fetch, SSE, NDJSON and error handling
  src/protocols/              OpenAI Chat, OpenAI Responses, Anthropic, Gemini,
                              Cohere, Azure, Bedrock
  src/server.js               HTTP server
  src/client.js               Too Many Fish client helper
```
