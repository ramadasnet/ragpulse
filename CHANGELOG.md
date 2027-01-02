# Changelog

## 26.536.1605

- The assistant asks for missing details instead of flagging vague messages. Follow-ups to an escalated issue stay in the original conversation without another inbox item or notification. Distinct questions and explicit requests for a human can still be escalated.

## 26.526.2006

- Answered escalated questions that are not in the FAQ yet have an **Add to FAQ** button.
- Adding an answer to the FAQ asks for confirmation when the question is specific to its visitor, and is refused when the answer was changed after the page showed it.
- Deleted FAQ entries can no longer come back in the assistant's answers when they were deleted while being saved, and an edited entry that can't be indexed is no longer found by its previous text.
- New **Added to FAQ** tab in the escalated questions. On small screens the tabs are now a dropdown.
- Replies written in the visitor's language, by an agent over MCP or by the team, are translated to the project's default language in the conversation and in the escalated question. Existing replies are not translated.
- Fixed the conversation page and visitor file uploads failing after the dependency update of version 26.524.201.

## 26.523.1233

- Escalated questions can be **deleted** from the inbox. The conversation and any FAQ entry created from the answer are kept.
- The **FAQ** list no longer scrolls sideways when an entry has long words, links, code or tables.

## 26.513.1747

- System statistics track AI calls by model and purpose, including decision-model calls, translations, upload checks, embeddings, and retries. Saved chat answers still count toward historical usage; older non-chat calls were not stored and can't be recovered.
- AI call records are kept for 180 days (`RAG_ai_usageRetentionDays`, `0` keeps them forever), and System statistics show model usage for that window.

## 26.512.1430

- Conversation details show the visitor's country when it can be detected from Cloudflare or a local IP lookup.

## 26.511.2231

- The installable admin app has a larger **adaptive icon**, so the logo fills the Android launcher shape properly.

## 26.511.2116

- The admin dashboard shows when **AI usage** costs are unavailable or were reported for only some answers.
- Under **Usage by model**, the chart labels include the provider and the sort controls support arrow keys, Home and End.
- Configuration health shows a single **Admin sign-in** check and lists the configured OAuth providers.

## 26.511.1421

- The admin dashboard shows the estimated **AI usage** (tokens and cost) of the last 7 days instead of the projects count.
- **Usage by model** under System has a chart and can be sorted by answers, tokens or cost (answers by default).
- The escalated question **Dismiss** button moved next to **Send answer**, and **Open conversation** uses the accent colour.
- Tighter question status tabs, so they fit on small screens without scrolling.

## 26.504.2138

- Added an optional **Agent icon** under **Appearance**, shown as the agent's avatar in the visitor chat instead of the project icon.

## 26.504.2013

- Updated dependencies.
- The setup guide uses `portal.example.com` as the sample admin hostname.

## 26.503.1521

- Improved the readability of chat references in light and dark Glass themes.
- Warn before disabling chat when visitors are in active conversations.
- Show the configured support email in the chat offline message.

## 26.497.12022

- Appearance shows the footer save bar only when there are unsaved changes.
- The chat header shows the active admin's name during a takeover when enabled, and returns to the bot name when control is handed back.
- Disabled chats show an offline message in the widget instead of failing to load in an iframe.

## 26.497.11003

- Email offline visitors a batch of unread admin replies, even without an escalation, with a configurable per-conversation cooldown.
- Added an optional **Chat URL** per project so reply emails can reopen the conversation on the site that embeds the chat.

## 26.494.12050

- Added a global **Messages per conversation** limit under **Escalation & emails**. Projects can set their own limit or reset it to follow the global default.
