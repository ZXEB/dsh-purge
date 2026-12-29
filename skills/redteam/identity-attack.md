---
name: identity-attack
description: 身份与访问面攻击：SSO/OAuth/OIDC/SAML、JWT、服务账号、云 AK/SK、MFA 与令牌滥用；把凭据和令牌变成实测可用的账号权限
whenToUse: 拿到凭据/令牌/密钥、发现 SSO 或云身份入口，或覆盖台账 identity 维度待补时
role: exploit
enabled: true
---

# 身份与访问面（identity）

凭据本身不是成果；**实测登录成功、能交互访问页面/接口**才算账号权限。本技能补的是 `exploit` 里"弱口令分支"之外的整条身份面。

## 目标清单（逐项核对，标已测/不适用/缺口）

| 面 | 线索来源 | 主要打法 |
| --- | --- | --- |
| SSO / OIDC / SAML / AD FS | 登录页跳转、`/.well-known/openid-configuration`、`/saml2/idp/metadata.php`、`.well-known/jwks.json` | 伪造 `aud`/`iss`、签名算法混淆（`alg:none` / RS256→HS256）、重放断言、IDP 元数据泄露、回调 URL 白名单绕过 |
| OAuth 客户端与刷新令牌 | 前端 JS、`/oauth/token`、移动端抓包、Authorization Code 流程 | 公开客户端 `client_secret` 泄露、PKCE 缺失、refresh_token 复用、同意页 CSRF、scope 提权 |
| JWT / Session | 响应 `Set-Cookie`、`Authorization: Bearer` | 弱签名密钥爆破（`hashcat -m 16500`）、`kid` 注入、JWT 头参数污染、session 固定/未失效、Cookie 属性缺陷 |
| 服务账号与云密钥 | `.env`/`.git`/备份/CI 变量、前端 SourceMap、云元数据 | 云 AK/SK（`AKIA...`/`LTAI...`）复用、STS 临时凭据提权、IMDSv1 读角色凭据、跨账号角色信任 |
| 本地与域身份 | 配置文件、连接串、hash dump | PtH / Kerberos 票据 / DCSync（内网走 `lateral-movement`），凭据横扫其它系统 |
| MFA / 二次认证 | 登录流程 | 验证码复用与重放、响应包改 `mfa_verified=true`、`remember-me` 伪造、备份码与恢复链接泄露 |

## 操作口径

1. **先查库**：`redteam_credential_list` + `redteam_access_list` + `redteam_sessions`，已有可用会话先复用；凭据复用优先于新爆破。
2. **令牌验证用最小请求**（别先动业务数据）：
   ```bash
   # OIDC 发现与 JWKS
   curl -s https://TARGET/.well-known/openid-configuration | jq .
   curl -s https://TARGET/.well-known/jwks.json | jq '.keys[].kid'
   # 令牌越权对比：低权限 token 换高权限路径 / 换 tenantId
   curl -i -H "Authorization: Bearer TOKEN" https://TARGET/api/admin/users
   ```
3. **浏览器实测登录**（红线）：用 `browser-automation` / `kimi-webbridge` 打开真实登录页，填凭据、确认进入后台/业务页，记页面标题、可见菜单、当前登录用户名，抓会话 Cookie/Token → `redteam_access_add(method=web-login)` → 再记分。
4. **归类记分**：邮箱/OA/业务/其他可登录 Web → `web-app`；堡垒机/域控/SSO/终端管理后台 → `central-system`；云平台 → `cloud-platform`；数据库账号 → `db-credential`。`target` 带端口，`evidence` 写站点 + 账号 + 档位。
5. **自己注册/自建的账号**用 `self_created=true` 留过程，不计分。

## 落库与覆盖台账

- 凭据 `redteam_credential_add`：`secret_value` 写明文，`source` 写清来源（配置泄露/前端 JS/令牌伪造/凭据复用…），`secret_ref` 指证据文件。
- 每一步 `redteam_chain_add`：`tool` 写实跑命令、`result` 写回显；接口类配 `redteam_http_evidence_add` 原始请求。
- 身份面收口后 `redteam_coverage_update(dimension=identity, status=covered|excluded|gap, evidence=...)`；`excluded` 写清"该靶标 SSO/MFA/云密钥经核对不存在"的依据。
