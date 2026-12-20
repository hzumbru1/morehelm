# Overseeker — Software & Autonomous AI Agent Risk Disclaimer

**Version:** `2026-12-16`

Overseeker is self-hosted orchestration software that connects AI models to real machines, terminals, filesystems, desktop GUIs, and Model Context Protocol (MCP) servers. Before using or deploying Overseeker, acknowledge the following operational risks:

1. **No Warranty / Zero Author Liability:** Overseeker is provided **"AS IS"** under the Apache License 2.0 and the accompanying `TERMS.md`, without warranties of any kind. The authors and contributors accept **no liability** for any damage, data loss, downtime, security incident, financial cost, or regulatory issue arising from running Overseeker in personal or corporate environments.
2. **Real System Execution:** Agents configured with local or Open Terminal devices can execute arbitrary shell commands, modify or delete files, commit/push git changes, and interact with live desktop windows ("Computer Use"). Always run sensitive workloads inside isolated containers, VMs, or non-production environments and keep verified backups.
3. **AI Hallucinations & Code Defects:** Large language models can fabricate facts, introduce security vulnerabilities, or run unintended commands. All AI-generated code, commands, reports, and interactive artifacts must be independently reviewed before production use.
4. **Credentials & Secrets:** Although Overseeker encrypts stored provider keys, MCP secrets, and SIEM webhook secrets at rest when `INSTANCE_SECRET_KEY` is configured, delivering secrets to agent devices exposes them to the agent runtime on those devices. Follow least-privilege scoping and rotate credentials regularly.
5. **Corporate & Regulatory Compliance:** Companies deploying Overseeker are solely responsible for their own security reviews, internal acceptable-use policies, third-party LLM provider agreements, data residency, and legal/regulatory compliance.

*Note: These documents are general technical-legal templates and do not constitute legal advice. Consult qualified legal counsel if your organization requires jurisdiction-specific agreements.*
