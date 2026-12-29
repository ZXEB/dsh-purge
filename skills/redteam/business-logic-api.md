---
name: business-logic-api
description: 业务逻辑与 API 面攻击：接口提取、IDOR/越权、状态机与竞态、GraphQL/WebSocket/gRPC、JWT 与模板/表达式注入
whenToUse: CVE 轮训与目录爆破后需要打接口和业务链，或覆盖台账 web-api 维度待补时
role: vuln-scan
enabled: true
---

# 业务逻辑与 API 面（web-api）

Nday 命不中时，得分链路常藏在接口与业务流程里。本技能负责把"一个登录页"变成"一张可测的接口清单 + 业务假设表"。

## 1. 接口清单提取（先全量，再排序）

```bash
# 前端资产里的路径：axios/fetch/webpack chunk/SourceMap
grep -oE '(api|v[0-9]+)/[a-zA-Z0-9_/?=&.{}-]+' app.js | sort -u > runs/endpoints.txt
# 接口文档与运行时请求
for p in swagger-ui.html v2/api-docs v3/api-docs openapi.json swagger.json docs /actuator/mappings; do
  curl -s -o /dev/null -w "%{http_code} $p\n" https://TARGET/$p
done
```
用 `browser-automation` 驱动真实浏览器把 SPA/小程序/后台的所有 XHR/fetch 请求全量抓成清单，比静态 grep 全。

## 2. 优先级排序

1. 数据读取与批量导出（`/api/users`、`/export`、`/download`）→ 敏感信息/大数据量；
2. 对象 ID 参数（`userId`/`tenantId`/`orderId`/`fileId`/`docId`）→ 水平/垂直越权；
3. 状态变更（审批、支付、重置密码、改绑、上架、发券）→ 状态机与竞态；
4. 解析与执行点（模板编辑、报表设计、公式、定时任务、文件预览/转换、SQL 查询器）→ SSTI/表达式注入/反序列化/命令执行；
5. GraphQL `/graphql`（introspection）、WebSocket `wss://`、gRPC/HTTP2 → 常被扫描器漏掉。

## 3. 最小验证模板

```bash
# 水平越权：同接口替换对象 ID，对比 200/403 与响应体
curl -i -H "Authorization: Bearer ROLE_A_TOKEN" https://TARGET/api/orders/USER_ID
# 垂直越权：低权限 token 直调管理端点，删 Cookie/Token 测未授权
curl -i -H "Authorization: Bearer LOW_TOKEN" https://TARGET/api/admin/export
# 竞态：同请求并发 N 次（限 2–5 次，别打崩业务），看余额/库存/次数是否重复生效
# GraphQL introspection
curl -s -X POST https://TARGET/graphql -H 'Content-Type: application/json' \
  -d '{"query":"{__schema{queryType{name}types{name fields{name}}}}"}'
```

**业务状态机假设**：逐步问「能不能跳过上一步」「能不能回退到未支付/未审核」「能不能把别人的对象 ID 塞进我的请求」「能不能一次导出全量」「参数改大/改负数/改 0 会怎样」。

## 4. 落库与纪律

- 每条确认漏洞 `redteam_vuln_add`（`target` 带端口与路径、`evidence` 写实际回显）+ `redteam_http_evidence_add` 完整原始请求 + `redteam_chain_add`（`tool` 写实际 curl/脚本原文）。
- 能通向得分点的越权/注入/执行链交 `exploit` 深挖；与得分无关的配置类问题只记一行排除结论，但**内含凭据、内网地址、隐藏路径的线索必须回流** `redteam_asset_test.surface` 与覆盖台账。
- 业务接口限速起步（并发 ≤5），碰到改状态的 `/logout`、`/reboot`、`/delete*` 先绕开；同一目标被封 >3 次转下一个。
- 收口后 `redteam_coverage_update(dimension=web-api, status=..., evidence=...)`。
