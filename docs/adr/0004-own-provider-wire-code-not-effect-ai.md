---
status: accepted
---

# Providers keep their own wire code instead of Effect's AI packages

Effect ships provider packages for Anthropic, OpenAI, OpenAI-compatible services and Bedrock, and the port does not
use them: `runtime/providers` is ported as it is, on Effect's HTTP client and sockets. The exact request bodies,
cache points, transcript conversion between formats and WebSocket steering are FreeHand's behaviour and are pinned by
tests; adopting another library's request shaping would be a redesign that the port could not be checked against.
The Anthropic provider moves from the vendor SDK to plain HTTP like the others.
