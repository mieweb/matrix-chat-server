# Embed federated chat in your app

[Watch the walkthrough](https://cdn.jsdelivr.net/gh/mieweb/matrix-chat-server@69a98c2112fedebaa5c4c5fe2da6325f62f7986c/walkthrough/matrix-chat-server.mp4) · [Download WebVTT captions](https://cdn.jsdelivr.net/gh/mieweb/matrix-chat-server@69a98c2112fedebaa5c4c5fe2da6325f62f7986c/walkthrough/matrix-chat-server.vtt) · [Open the sandbox](https://superchat-lab.os.mieweb.org/matrix/)

The headings jump to each chapter of the same video. The text below is the narration.

## [0:00 · Embed Matrix Chat Server](https://cdn.jsdelivr.net/gh/mieweb/matrix-chat-server@69a98c2112fedebaa5c4c5fe2da6325f62f7986c/walkthrough/matrix-chat-server.mp4#t=0)

Bring federated chat into your own TypeScript or JavaScript app. Say your team works with a design studio. You each embed Matrix Chat Server. Now you can share a project room, while your internal conversations stay private.

## [0:18 · Catch a bait and switch in the sandbox](https://cdn.jsdelivr.net/gh/mieweb/matrix-chat-server@69a98c2112fedebaa5c4c5fe2da6325f62f7986c/walkthrough/matrix-chat-server.mp4#t=18)

In the sandbox, Sam says yes to coffee. Then Alex edits the question. Suddenly, Sam looks ready to fake a medical emergency. Open the edit history, and you can see the bait and switch.

Sam’s reply needs review. Riley’s came after the edit. Alex suggests coffee tomorrow instead. Only Sam can reconfirm that yes, even from another server. Now all three servers agree.

## [0:48 · Inspect tool calls and rich replies in SuperChat](https://cdn.jsdelivr.net/gh/mieweb/matrix-chat-server@69a98c2112fedebaa5c4c5fe2da6325f62f7986c/walkthrough/matrix-chat-server.mp4#t=48)

What if an assistant helps with the coffee order? SuperChat folds the finished tool calls into a single line. Open it to check the inputs and results. SuperChat renders Markdown, math, and even a Mermaid diagram, all in one answer.

## [1:06 · Start a local room and choose how people sign in](https://cdn.jsdelivr.net/gh/mieweb/matrix-chat-server@69a98c2112fedebaa5c4c5fe2da6325f62f7986c/walkthrough/matrix-chat-server.mp4#t=66)

Want to run your own chat server? One command opens a private room. In anonymous mode, pick a name and start chatting. Or use OpenID Connect to verify everyone on your server, including invited guests.

## [1:23 · Invite a guest or connect another server](https://cdn.jsdelivr.net/gh/mieweb/matrix-chat-server@69a98c2112fedebaa5c4c5fe2da6325f62f7986c/walkthrough/matrix-chat-server.mp4#t=83)

A browser guest visits your server. A partner server keeps its own copy. In either sign-in mode, the servers still sign every event. To verify everyone’s identity, both servers must require sign-in. Embed chat in your app, and federate the rooms you choose.

## Try the examples

- [Embed the server](../README.md#embed-the-server-and-enable-federation) with your application’s identity, storage and federation settings.
- [Reproduce the edit](../README.md#what-did-sam-say-yes-to) across Fastify, Meteor and Hono. The sandbox tracks which revision each reply addressed.
- [Configure SuperChat](https://github.com/mieweb/ui/blob/20bf36ed22abf67d224ba0e071805d79fe25aa0e/src/components/SuperChat/README.md#tool-calls--thinking) to show tool approvals and group completed calls. In the video a sample app supplies the café data. The two tools report 18 cups and 3 cups per minute. SuperChat renders the six-minute calculation and pickup timeline.
- [Run the launcher preview](../README.md#try-it-now) with `npx mxchat --anon`. For a verified account, [configure an OIDC provider](https://github.com/mieweb/matrix-chat-server/blob/85352673818cba0617d9d6063467765e84289356/docs/launcher-oidc.md). The demo uses a test provider. Each server verifies its own participants.
