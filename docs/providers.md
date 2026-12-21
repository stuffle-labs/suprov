# Provider data policy and free tiers

Generated from `providers/*.yaml` by `scripts/gen-providers-doc.mjs`. A number appears only when it cites a
provider page and the date it was checked; everything else is **learned at runtime** from response headers,
credit APIs and 429s. Policy flags likewise appear only with a cited source; `?` means the provider does
not state it (and `no-train` routing excludes such providers). Always check the provider's current terms.

| Provider | Free tier | Limits | Trains on free data | Card required | Commercial use on free | Policy source | Status |
|---|---|---|---|---|---|---|---|
| [Aion Labs](https://aionlabs.ai/) | daily | learned at runtime | ? | ? | ? | — | verified |
| [Cloudflare Workers AI](https://dash.cloudflare.com/sign-up) | daily | neuronsPerDay 10000 ([source](https://developers.cloudflare.com/workers-ai/platform/pricing/), 2026-12-14) | no | no | yes | [1](https://developers.cloudflare.com/workers-ai/platform/privacy/) [2](https://developers.cloudflare.com/workers-ai/platform/pricing/) [3](https://www.cloudflare.com/terms/) | verified |
| [Google AI Studio (Gemini API)](https://aistudio.google.com/) | daily | learned at runtime | yes | ? | ? | [1](https://ai.google.dev/gemini-api/terms) | verified |
| [Groq](https://console.groq.com/) | daily | learned at runtime | no | ? | ? | [1](https://console.groq.com/docs/your-data) | verified |
| [Inpherio](https://inpherio.co.uk/) | daily | rpd 25 ([source](https://inpherio.co.uk/free-models), 2026-12-14) | ? | ? | ? | — | verified |
| [Kilo Code Gateway (free pool)](https://kilo.ai/) | daily | learned at runtime | ? | ? | ? | — | verified |
| [LLM7.io](https://llm7.io/) | daily | learned at runtime | ? | ? | ? | — | verified |
| [ModelScope API-Inference](https://modelscope.cn/) | daily | learned at runtime | ? | ? | ? | — | partial |
| [NVIDIA NIM (build.nvidia.com)](https://build.nvidia.com/) | daily | learned at runtime | ? | ? | ? | — | partial |
| [OpenRouter (:free models)](https://openrouter.ai/) | daily | rpm 20, rpd 50 ([source](https://openrouter.ai/docs/api-reference/limits), 2026-12-14) | yes | ? | ? | [1](https://openrouter.ai/docs/guides/privacy/logging) | verified |
| [OVHcloud AI Endpoints](https://endpoints.ai.cloud.ovh.net/) | daily | rpm 2 ([source](https://help.ovhcloud.com/csm/en-gb-public-cloud-ai-endpoints-capabilities), 2026-12-14) | ? | ? | ? | — | verified |
| [Pollinations.AI](https://enter.pollinations.ai/) | daily | learned at runtime | ? | ? | ? | — | unverified |
| [SambaNova Cloud](https://cloud.sambanova.ai/) | daily | rpm 20, rpd 20, tpd 200000 ([source](https://docs.sambanova.ai/docs/en/models/rate-limits), 2026-12-14) | ? | no | ? | [1](https://docs.sambanova.ai/docs/en/models/rate-limits) | verified |
| [SiliconFlow](https://cloud.siliconflow.com/) | daily | learned at runtime | ? | ? | ? | — | partial |
| [Vaaya](https://vaaya.ai/) | daily | rpm 30, tpd 200000 ([source](https://vaaya.ai/free-llm-api), 2026-12-14) | no | no | ? | [1](https://vaaya.ai/free-llm-api) | verified |
| [Z.ai / Zhipu BigModel](https://z.ai/) | daily | learned at runtime | ? | ? | ? | — | verified |
| [ZenMux](https://zenmux.ai/login) | daily | learned at runtime | ? | ? | ? | — | partial |
| [AxForge](https://axforge.ai/) | monthly | monthlyTokens 3000000 ([source](https://axforge.ai/pricing/), 2026-12-14) | no | yes | ? | [1](https://axforge.ai/) [2](https://axforge.ai/pricing/) | verified |
| [Cohere (Trial key)](https://dashboard.cohere.com/welcome/register) | monthly | rpm 20, monthlyRequests 1000 ([source](https://docs.cohere.com/docs/rate-limits), 2026-12-14) | ? | ? | no | [1](https://docs.cohere.com/docs/rate-limits) | verified |
| [Gonka Broker](https://gonkabroker.com/free-llm-api/) | monthly | monthlyTokens 1000000 ([source](https://gonkabroker.com/free-llm-api/), 2026-12-14) | ? | no | ? | [1](https://gonkabroker.com/free-llm-api/) | partial |
| [IBM watsonx.ai](https://dataplatform.cloud.ibm.com/registration/stepone) | monthly | monthlyTokens 300000 ([source](https://www.ibm.com/products/watsonx-ai/pricing), 2026-12-14) | ? | ? | ? | — | unverified |
| [Modal (serverless GPU; self-deploy vLLM)](https://modal.com/signup) | monthly | monthlyCreditsUsd 30 ([source](https://modal.com/pricing), 2026-12-14) | ? | ? | ? | — | unverified |
| [Runcrate](https://www.runcrate.ai/inference/free) | monthly | learned at runtime | ? | ? | ? | — | verified |
| [Vercel AI Gateway](https://vercel.com/signup) | monthly | monthlyCreditsUsd 5 ([source](https://vercel.com/docs/ai-gateway/pricing), 2026-12-14) | ? | ? | ? | — | partial |
| [Voyage AI (embeddings)](https://dash.voyageai.com/) | monthly | trialTokensPerModel 200000000 ([source](https://docs.voyageai.com/docs/pricing), 2026-12-14) | ? | ? | ? | — | unverified |
| [AI21 Studio](https://studio.ai21.com/) | trial | learned at runtime | ? | ? | ? | — | unverified |
| [Alibaba Cloud Model Studio (DashScope / Qwen)](https://www.alibabacloud.com/product/modelstudio) | trial | learned at runtime | ? | ? | ? | — | unverified |
| [AssemblyAI (STT)](https://www.assemblyai.com/dashboard/signup) | trial | learned at runtime | ? | ? | ? | — | unverified |
| [AWS Bedrock (BYO key)](https://aws.amazon.com/free/) | trial | learned at runtime | ? | ? | ? | — | unverified |
| [Azure OpenAI / Azure AI Foundry (BYO key)](https://azure.microsoft.com/free/) | trial | learned at runtime | no | ? | ? | [1](https://learn.microsoft.com/en-us/legal/cognitive-services/openai/data-privacy) | unverified |
| [Cerebras Inference](https://cloud.cerebras.ai/) | trial | trialCreditsUsd 5 ([source](https://inference-docs.cerebras.ai/support/rate-limits), 2026-12-14) | ? | ? | ? | — | partial |
| [Deepgram (STT/TTS)](https://console.deepgram.com/signup) | trial | learned at runtime | ? | ? | ? | — | unverified |
| [DeepInfra](https://deepinfra.com/) | trial | learned at runtime | no | ? | ? | [1](https://deepinfra.com/docs/data) | unverified |
| [fal.ai](https://fal.ai/) | trial | learned at runtime | ? | ? | ? | — | unverified |
| [Fireworks AI](https://fireworks.ai/) | trial | learned at runtime | no | ? | ? | [1](https://docs.fireworks.ai/guides/security_compliance/data_handling) | unverified |
| [Google Vertex AI (API key)](https://console.cloud.google.com/expressmode) | trial | learned at runtime | no | ? | ? | [1](https://cloud.google.com/vertex-ai/generative-ai/docs/data-governance) | partial |
| [Google Vertex AI (BYO / enterprise)](https://cloud.google.com/vertex-ai) | trial | learned at runtime | no | ? | ? | [1](https://cloud.google.com/vertex-ai/generative-ai/docs/data-governance) | unverified |
| [Hyperbolic](https://app.hyperbolic.xyz/) | trial | learned at runtime | ? | ? | ? | — | unverified |
| [Inference.net](https://inference.net/) | trial | learned at runtime | ? | ? | ? | — | unverified |
| [Jina AI (embeddings/rerank/reader)](https://jina.ai/) | trial | learned at runtime | ? | ? | ? | — | unverified |
| [MiniMax](https://platform.minimax.io/) | trial | learned at runtime | ? | ? | ? | — | unverified |
| [Nebius Token Factory / AI Studio](https://studio.nebius.com/) | trial | learned at runtime | ? | ? | ? | — | unverified |
| [Novita AI](https://novita.ai/) | trial | learned at runtime | no | ? | ? | [1](https://novita.ai/legal/privacy-policy) | unverified |
| [Replicate](https://replicate.com/) | trial | learned at runtime | ? | ? | ? | — | unverified |
| [Sarvam AI (Token Factory)](https://dashboard.sarvam.ai/) | trial | learned at runtime | ? | ? | ? | — | partial |
| [Scaleway Generative APIs](https://console.scaleway.com/register) | trial | learned at runtime | no | ? | ? | [1](https://www.scaleway.com/en/docs/generative-apis/reference-content/data-privacy/) | unverified |
| [Upstage (Solar)](https://console.upstage.ai/) | trial | learned at runtime | ? | ? | ? | — | unverified |
| [xAI (Grok)](https://console.x.ai/) | trial | learned at runtime | ? | ? | ? | — | unverified |
| [Anthropic](https://console.anthropic.com/) | none | learned at runtime | no | ? | ? | [1](https://privacy.anthropic.com/en/articles/7996868-is-my-data-used-for-model-training) | partial |
| [Chutes.ai](https://chutes.ai/) | none | learned at runtime | no | ? | ? | [1](https://chutes.ai/privacy) | partial |
| [DeepSeek](https://platform.deepseek.com/) | none | learned at runtime | ? | ? | ? | — | partial |
| [Featherless AI](https://featherless.ai/) | none | learned at runtime | ? | ? | ? | — | unverified |
| [Hugging Face Inference Providers](https://huggingface.co/join) | none | paidPlanMonthlyCreditsUsd 2 ([source](https://huggingface.co/docs/inference-providers/pricing), 2026-12-14) | ? | ? | ? | — | verified |
| [Mistral La Plateforme](https://console.mistral.ai/) | none | learned at runtime | yes | ? | ? | [1](https://help.mistral.ai/en/articles/347617-do-you-use-my-user-data-to-train-your-artificial-intelligence-models) | partial |
| [Moonshot AI (Kimi)](https://platform.moonshot.ai/) | none | learned at runtime | ? | ? | ? | — | unverified |
| [OpenAI](https://platform.openai.com/signup) | none | learned at runtime | no | ? | ? | [1](https://openai.com/enterprise-privacy/) | partial |
| [Perplexity API](https://www.perplexity.ai/) | none | learned at runtime | ? | ? | ? | — | unverified |
| [Together AI](https://api.together.ai/) | none | learned at runtime | no | ? | ? | [1](https://www.together.ai/privacy) | partial |
| [Anthropic Messages-compatible server (self-host)](https://docs.anthropic.com/en/api/messages) | self-host | learned at runtime | ? | ? | ? | — | experimental |
| [ComfyUI](https://github.com/comfyanonymous/ComfyUI) | self-host | concurrency 1 ([source](https://github.com/comfyanonymous/ComfyUI/blob/master/main.py), 2026-12-14) | no | no | yes | [1](https://github.com/comfyanonymous/ComfyUI/blob/master/LICENSE) | experimental |
| [llama.cpp (llama-server)](https://github.com/ggml-org/llama.cpp) | self-host | learned at runtime | no | no | yes | [1](https://github.com/ggml-org/llama.cpp/blob/master/LICENSE) | partial |
| [LM Studio (local server)](https://lmstudio.ai/) | self-host | learned at runtime | no | no | yes | [1](https://lmstudio.ai/app-terms) | partial |
| [LocalAI](https://localai.io/) | self-host | learned at runtime | no | no | yes | [1](https://github.com/mudler/LocalAI/blob/master/LICENSE) | partial |
| [Ollama (local)](https://ollama.com/) | self-host | learned at runtime | no | no | yes | [1](https://github.com/ollama/ollama/blob/main/LICENSE) | partial |
| [Video generation server (OpenAI videos API, self-host)](https://platform.openai.com/docs/api-reference/videos) | self-host | learned at runtime | ? | ? | ? | — | experimental |
| [vLLM (self-host)](https://docs.vllm.ai/) | self-host | learned at runtime | no | no | yes | [1](https://github.com/vllm-project/vllm/blob/main/LICENSE) | partial |
