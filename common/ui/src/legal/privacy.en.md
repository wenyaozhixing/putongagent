---
title: Privacy Policy
updated: 2026-10-10
---

This Privacy Policy explains how the Proto Agent software (the "Software") and this website handle data. The core principle is one sentence: **local-first — your data stays on your own machine by default.**

## 1. Scope and Roles

- **This website and download site**: we are the data controller for the limited data described in Section 4.
- **The Proto Agent instance you deploy yourself**: **you are the data controller**. Conversations, attachments, agent assets and configuration in that instance are stored on your machine. We cannot access or read them, and we do not process them.

## 2. Local Data

The Software stores agents, sessions, attachments and model connection settings in a local data directory (by default `~/.local/share/proto-agent` on Linux/macOS). You can view, export or delete that directory at any time; deleting it or uninstalling the Software removes the data. We never receive it.

## 3. The Only Outbound Paths

The Software **does not connect to the network by default, reports no usage data, has no telemetry and no crash reporting**. Data leaves your machine only when:

- **Calling a model provider**: when you trigger agent work, the prompt and context are sent to the model provider **you configured yourself**. That provider's own privacy policy governs its handling; we are not a party to that relationship.
- **Checking for updates**: the Software may request the version manifest (`latest.json`) published by this website. That request contains only ordinary HTTP information, not your business data.
- **Third-party integrations you enable**: if you configure a bot or other integration, data is sent to that service under its own terms.

## 4. Website and Download Data

When you visit this website or click a download, our servers record ordinary access logs including **IP address, User-Agent, time and request path**. We use this data only to:

- secure the service, prevent abuse and diagnose faults;
- produce **aggregated** download statistics (total download requests, and unique downloads deduplicated by IP+UA per day) for operational analysis.

We **do not use advertising cookies, do not perform cross-site tracking, do not use third-party analytics, and do not sell personal information** (CCPA).

## 5. Retention

Access logs are retained for **30 days** by default. Aggregated statistics contain no personally identifiable information and may be retained longer.

## 6. International Transfers

This website may be delivered through a global CDN, and logs may be processed in countries other than yours (including where we or our providers operate). We apply reasonable technical and organizational measures to protect this data.

## 7. Your Rights

- **Website data**: you have the right to access, correct or delete your personal data, or to object to / restrict our processing. Contact us at the address below (GDPR, CCPA and similar laws).
- **Local instance data**: the data is on your machine; you can view, export or delete it directly without involving us.

## 8. Children

The Software and website are not directed to children under 16, and we do not knowingly collect their personal data.

## 9. Changes and Contact

Updates to this Policy will be published on this website with a revised "last updated" date. For questions or requests, contact: **988152321@qq.com**.
