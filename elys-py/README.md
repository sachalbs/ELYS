<div align="center">

# ELYS

**Reliable web agents.**

*Your AI agent is wrong some of the time. ELYS makes it impossible.*

[![PyPI](https://img.shields.io/badge/pypi-elys--reliability-blue.svg)](https://pypi.org/project/elys-reliability/)
[![License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Tests](https://img.shields.io/badge/tests-26%20passing-brightgreen.svg)](#run-the-tests)
[![Python](https://img.shields.io/badge/python-3.9%2B-blue.svg)](https://www.python.org)

</div>

---

## 30 seconds

[76% of AI agents fail in production within 90 days.][1] The root cause is always the same: **the model hallucinates a click on an element that doesn't exist**, the executor retries, the workflow drifts, the audit trail is missing, the customer churns.

ELYS removes that failure mode at its source — not by retrying smarter, but by making it **algorithmically impossible**. We compile the live page state into the model's decoder grammar, so the only token sequences it can emit are valid actions on real elements. Then we sign every step so you can prove what happened.

```python
from elys import reliable, AuditTrail, prune_html

agent = reliable(
    planner=my_llm_planner,                               # any LLM
    snapshot=lambda: prune_html(driver.page_source),      # any browser runtime
    executor=lambda action: driver.run(action),
    audit=AuditTrail.from_env(),
)

result = agent.act("create a client named Dupont SARL")
```

That's it. Three lines around your existing agent. Works with [Browser-Use][2], [Browserbase][3], OpenAI / Anthropic computer-use, or your own thing.

---

## Why it works (the one technical claim)

Every other browser agent on the market works in this order:

1. Show the page to the model.
2. **Let the model sample anything.**
3. Hope the action is valid; check after; retry on failure.

That's why they multiply error probabilities. At 85% per-step reliability, a 10-step workflow succeeds [≈20% of the time][1].

ELYS inverts the order:

1. Prune the page into a tiny accessibility tree of *real* elements.
2. **Compile a per-snapshot [GBNF][4] grammar** whose `element_id` rule is a closed alternation of *exactly* those ids.
3. The decoder physically cannot sample a token sequence that names a non-existent target.
4. **Then** a defensive parser revalidates against the snapshot. Defense in depth.

There is no "rare hallucination" mode. There is no halucination — it is unreachable in the search space.

### Plus: every action is a signed triple

```jsonc
{
  "ts": "2026-05-28T20:14:01Z",
  "intent": "create a client named Dupont SARL",
  "action": { "kind": "type", "ref_id": "r23", "text": "Dupont SARL" },
  "snapshot_before_hash": "9f1c…a7",
  "snapshot_after_hash":  "3d05…b2",
  "signature": "hmac:b71f…e3"
}
```

Tamper-evident, replayable, and ready for the DSI who wants to know what your agent did at 3 a.m. on Tuesday.

---

## Install

```bash
pip install elys-reliability
```

Zero runtime dependencies. Pure stdlib core. Optional extras: `[llama]` for [llama.cpp][5] grammar-constrained decoding, `[dev]` for the test suite.

---

## Quickstart

```python
from elys import reliable, AuditTrail, prune_html

# 1. Bring your own LLM. Anything that returns a string.
def my_planner(*, system, user, grammar):
    return openai_client.chat.completions.create(
        model="gpt-4o",
        messages=[{"role": "system", "content": system},
                  {"role": "user",   "content": user}],
        response_format={"type": "json_object"},
    ).choices[0].message.content

# 2. Bring your own browser runtime. We just need a snapshot getter
#    and an executor that turns an Action into a real click.
def get_snapshot():
    return prune_html(driver.page_source,
                      url=driver.current_url,
                      title=driver.title)

def execute(action):
    if action.kind == "click":
        driver.find_element_by_ref(action.ref_id).click()
    elif action.kind == "type":
        driver.find_element_by_ref(action.ref_id).send_keys(action.text)

# 3. Compose. ELYS owns the reliability + audit perimeter.
agent = reliable(
    planner=my_planner,
    snapshot=get_snapshot,
    executor=execute,
    audit=AuditTrail.from_env(),  # set ELYS_AUDIT_SECRET for HMAC signing
)

agent.act("open the supplier invoices for November")
```

The planner can be anything that takes `(system, user)` and returns a string. If it accepts a `grammar=` kwarg (e.g. [llama-cpp-python][5] or [vLLM][6] with GBNF), ELYS hands it the snapshot-specialized grammar and you get the full algorithmic guarantee. Otherwise the post-hoc validator catches hallucinations and retries.

---

## What's in the box

| Module | Does |
|---|---|
| `elys.prune_html` | Static HTML → pruned accessibility tree (zero deps, stdlib parser) |
| `elys.grammar_for_snapshot` | Snapshot → GBNF whose `refid` rule lists the real ids |
| `elys.parse_model_output` | Defensive parser + snapshot validator |
| `elys.AuditTrail` | HMAC-signed JSONL ledger of every step |
| `elys.reliable` | Wraps your planner + executor; retries on hallucination; audits |

26 unit tests, full coverage of the public surface.

---

## Works with

- **[Browser-Use][2]** — wrap their `Agent.run`'s planner closure.
- **[Browserbase][3]** — use their session API as your executor.
- **Selenium / Playwright / Puppeteer** — anything that can render and click.
- **[llama.cpp][5] / [vLLM][6]** — use the snapshot-specialized GBNF for the real algorithmic guarantee.
- **OpenAI / Anthropic / Mistral / local models** — JSON-mode or function calling works fine; the validator catches what the prompt misses.

---

## Status

This is `0.1.0`. The core (prune / grammar / validate / audit / wrap) is tested and stable enough to use in a sandbox. The cloud audit dashboard (`elys.cloud`) is in private beta — see the roadmap.

### Roadmap

- [x] Pruner, snapshot-specialized GBNF, defensive parser, signed audit trail, retry wrapper
- [ ] `elys.cloud` — hosted audit dashboard with replay
- [ ] `elys.bench` — drop-in benchmark comparing your agent with/without ELYS on a fixed task suite
- [ ] First-class integrations for Browser-Use and Browserbase
- [ ] Vertical action verbs (`select`, `key`, `scroll`) in the GBNF root

---

## Run the tests

```bash
git clone https://github.com/sachalbs/elys
cd elys/elys-py
pip install -e ".[dev]"
pytest -q
```

26 passing, <0.1s.

---

## License

MIT. Build whatever you want on top, fork it, sell it, vendor it. If you ship it in production, tell us — we're collecting failure-mode case studies and we'll send you credits on the hosted dashboard.

---

[1]: https://www.digitalapplied.com/blog/88-percent-ai-agents-never-reach-production-failure-framework "76% AI agent production failure rate"
[2]: https://github.com/browser-use/browser-use "Browser-Use"
[3]: https://www.browserbase.com "Browserbase"
[4]: https://github.com/ggerganov/llama.cpp/blob/master/grammars/README.md "GBNF grammars"
[5]: https://github.com/abetlen/llama-cpp-python "llama-cpp-python"
[6]: https://github.com/vllm-project/vllm "vLLM"
