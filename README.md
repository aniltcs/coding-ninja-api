# QueryRouter API

Stateless multi-tool research agent REST API powered by `gpt-4o-mini` (via OpenRouter or OpenAI) with live DuckDuckGo, Wikipedia, arXiv, and PubMed tool calling.

## Features

- **Multi-tool agent loop**: Automatically invokes `duckduckgo_search`, `wikipedia`, `arxiv`, and `pubmed` when external information is needed.
- **Bounded execution**: Enforces a maximum of 3 tool calls per user query and 12-second upstream request timeouts.
- **Stateless chat history**: Accepts optional `chat_history` (`user` and `assistant` messages) per request without server-side sessions.
- **Vercel-ready**: Configured with `api/index.ts` and `vercel.json` for serverless deployment, plus local Express development support.

## Endpoints

| Method | Path | Description |
| --- | --- | --- |
| `POST` | `/api/chat` (aliases: `/api/query`, `/chat`, `/query`) | Send a `query` (and optional `chat_history`) to the research agent |
| `GET` | `/docs` (alias: `/api/docs`) | JSON API documentation and usage examples |
| `GET` | `/api/openapi.json` | OpenAPI 3.1.0 specification |
| `GET` | `/api/health` (alias: `/health`) | Check key configuration status and registered tools |
| `POST` | `/api/tools/run` | Execute a single tool (`duckduckgo_search`, `wikipedia`, `arxiv`, `pubmed`) directly |

## Environment Variables

Configure one of the following server-side API keys (never expose these in client-side code):

- `OPENROUTER_API_KEY` — OpenRouter API key for `gpt-4o-mini` at `https://openrouter.ai/api/v1`
- `OPENAI_API_KEY` — Supported as a fallback (routes `sk-or-*` keys to OpenRouter and standard keys to OpenAI)

See `.env.example` for reference.

## Local Development

```bash
npm install
npm run dev
```

The API listens on `http://localhost:3000`.

## Deploy to Vercel

1. Push this repository to GitHub.
2. Import the repository in [Vercel](https://vercel.com/new).
3. In **Project Settings -> Environment Variables**, add `OPENROUTER_API_KEY` (or `OPENAI_API_KEY`).
4. Deploy. `vercel.json` routes all requests to `api/index.ts`.

## Python Client Example

```python
import requests

API_URL = "https://<your-vercel-domain>/api/chat"
chat_history = []

while True:
    user_message = input("Please enter your message: ").strip()
    if not user_message:
        continue
    if user_message.lower() in ["exit", "stop", "break"]:
        break

    res = requests.post(
        API_URL,
        json={"query": user_message, "chat_history": chat_history},
        timeout=60,
    )
    res.raise_for_status()
    data = res.json()

    print("\nResponse:", data["response"])
    print("Tools used:", [t["name"] for t in data.get("tool_calls", [])], "\n")

    chat_history.append({"role": "user", "content": user_message})
    chat_history.append({"role": "assistant", "content": data["response"]})
```
