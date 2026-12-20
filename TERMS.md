# Overseeker — Self-Hosted Software Terms of Use & Operator Responsibility Agreement

**Version:** `2026-12-16`

> **Notice:** This document provides standard self-hosted software terms, warranty disclaimers, and limitation-of-liability protections for organizations deploying Overseeker. Before using Overseeker for commercial distribution, paid licensing, or regulated production environments, have qualified legal counsel review and tailor these terms for your jurisdiction.

By downloading, installing, self-hosting, configuring, accessing, or using Overseeker (the "Software"), you—individually and on behalf of any company, employer, or legal entity for which you deploy or operate the Software ("Operator" or "You")—agree to the following terms alongside the accompanying `LICENSE` (Apache-2.0) and `DISCLAIMER.md`.

---

## 1. Self-Hosted Deployment Model & No Managed Service

Overseeker is self-hosted software designed to run solely on infrastructure controlled by the Operator. The Software's authors, copyright holders, maintainers, and contributors (collectively, the "Authors") do **not** host, operate, monitor, audit, or maintain Your deployment, do **not** have access to Your data, devices, credentials, or AI prompts, and provide **no** service-level agreement (SLA), uptime commitment, security monitoring, or technical support unless separately agreed in a signed written contract.

## 2. "AS-IS" Provision & Disclaimer of All Warranties

TO THE MAXIMUM EXTENT PERMITTED BY APPLICABLE LAW, THE SOFTWARE IS PROVIDED **"AS IS"** AND **"AS AVAILABLE"**, WITH ALL FAULTS AND WITHOUT WARRANTY OR CONDITION OF ANY KIND, EXPRESS, IMPLIED, OR STATUTORY, INCLUDING WITHOUT LIMITATION ANY IMPLIED WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, TITLE, QUIET ENJOYMENT, NON-INFRINGEMENT, SECURITY, ACCURACY, OR RELIABILITY.

THE AUTHORS DO NOT WARRANT THAT THE SOFTWARE WILL BE UNINTERRUPTED, ERROR-FREE, SECURE, FREE OF VULNERABILITIES, OR COMPATIBLE WITH ANY PARTICULAR AI MODEL, OPERATING SYSTEM, DEVICE, OR THIRD-PARTY INTEGRATION.

## 3. Limitation of Liability

TO THE MAXIMUM EXTENT PERMITTED BY APPLICABLE LAW, IN NO EVENT AND UNDER NO LEGAL THEORY—WHETHER IN CONTRACT, TORT (INCLUDING NEGLIGENCE), STRICT LIABILITY, STATUTORY LIABILITY, OR OTHERWISE—SHALL THE AUTHORS BE LIABLE TO YOU, YOUR ORGANIZATION, YOUR CUSTOMERS, OR ANY THIRD PARTY FOR ANY:

- DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, PUNITIVE, OR CONSEQUENTIAL DAMAGES;
- LOSS OF PROFITS, REVENUE, GOODWILL, BUSINESS OPPORTUNITY, OR DATA;
- WORK STOPPAGE, SYSTEM FAILURE, DEVICE COMPROMISE, OR MALFUNCTION;
- UNAUTHORIZED ACCESS TO OR EXFILTRATION OF SECRETS, CREDENTIALS, SOURCE CODE, OR PERSONAL DATA;
- COSTS OF PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; OR
- ACTIONS TAKEN OR OMITTED BY AUTONOMOUS AI AGENTS, SHELL COMMANDS, FILE MODIFICATIONS, DESKTOP AUTOMATION, OR THIRD-PARTY MCP SERVERS;

ARISING OUT OF OR RELATING TO THE DOWNLOAD, DEPLOYMENT, CONFIGURATION, USE, OR INABILITY TO USE THE SOFTWARE, EVEN IF THE AUTHORS HAVE BEEN ADVISED OF THE POSSIBILITY OF SUCH DAMAGES.

WHERE APPLICABLE LAW DOES NOT ALLOW THE COMPLETE EXCLUSION OF LIABILITY, THE AUTHORS' AGGREGATE LIABILITY FOR ALL CLAIMS RELATING TO THE SOFTWARE SHALL NOT EXCEED ZERO U.S. DOLLARS (\$0.00) FOR FREE/OPEN-SOURCE USE, OR THE MINIMUM AMOUNT REQUIRED BY MANDATORY APPLICABLE LAW.

## 4. Operator Indemnification

If You deploy, operate, customize, or make the Software available within a company, organization, or to third parties, You agree to **defend, indemnify, and hold harmless** the Authors from and against any and all third-party claims, demands, regulatory actions, fines, losses, damages, liabilities, and reasonable legal fees arising out of or relating to:

1. Your deployment, hosting, network exposure, or misconfiguration of the Software;
2. Your organization's prompts, files, repositories, credentials, MCP servers, skills, plugins, or AI-generated outputs;
3. Actions executed on Your devices or third-party systems via terminals, file tools, desktop computer use, or MCP integrations; or
4. Your violation of applicable law, third-party terms of service, intellectual property rights, or privacy/regulatory obligations.

## 5. Autonomous AI Agents & Operational Responsibility

Overseeker orchestrates AI coding and computer-use agents that can read and modify files, run shell commands, interact with desktop GUIs, call external APIs, and connect to Model Context Protocol (MCP) servers.

- **Human Oversight Required:** AI outputs may be inaccurate, insecure, incomplete, or destructive. The Operator and its authorized users are solely responsible for reviewing, testing, sandboxing, and approving agent actions, code changes, diffs, and external requests before relying on them.
- **Least Privilege & Isolation:** The Operator is solely responsible for hardening host machines, configuring OS/container sandboxes, enforcing RBAC/SSO/governance policies, rotating credentials, and scoping MCP server permissions.

## 6. Third-Party Models, Tools, MCP Servers & Plugins

The Software connects to third-party AI model providers, local inference engines, CLI harnesses, MCP servers, and organization-authored skills or plugins. The Authors do not endorse, control, or assume any responsibility or liability for third-party software, APIs, pricing, billing, model outputs, licensing compliance, or data handling practices. Your use of any third-party service is governed exclusively by your agreements with those providers.

## 7. Data Protection, Security & Regulatory Compliance

The Operator is solely responsible as the data controller/operator for:

- Compliance with applicable privacy, employment, export-control, and industry regulations (including, where applicable, GDPR, CCPA/CPRA, HIPAA, SOC 2, ISO 27001, and PCI-DSS);
- Obtaining all necessary notices and consents from employees, contractors, and end users;
- Configuring encryption keys (`INSTANCE_SECRET_KEY`), TLS, authentication/SSO, audit log retention, SIEM forwarding, and backup security.

## 8. Acceptance & Updates

By clicking **"Accept & Continue"** in the Overseeker interface or deploying the Software in your environment, You represent that You have the authority to bind Yourself (and, if acting on behalf of an organization, that organization) to these terms. Updated terms versions may require re-acceptance within the application.
