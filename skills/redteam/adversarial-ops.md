---
name: adversarial-ops
description: 对抗与噪声预算面：WAF/EDR/日志蜜罐识别、限速与出口轮换、针对性绕过、噪声预算与降级结论
whenToUse: 目标有 WAF/防护、出现封禁或需要控制扫描噪声，或覆盖台账 adversarial 维度待补时
role: vuln-scan
enabled: true
---

# 对抗与噪声预算（adversarial）

预设模板过去对防护只有"降速、被封 >3 次放弃"两句话。真实演练要先**识别防护、算噪声预算、选绕过或降级**，把结论写进台账。

## 1. 指纹识别（先看清对手，再开火）

```bash
# WAF / CDN / 中间件响应头与拦截页
curl -i -s https://TARGET/ | head -40
curl -i -s 'https://TARGET/?id=1%20AND%201=1' | head -40
```
记录：Server/X-Powered-By、Set-Cookie 特征（`incapsula`、`aws-waf-token`、`__cf_bm`）、拦截页标题与状态码、TLS 指纹与证书颁发者、是否 CDN 前置。用 `web-fingerprint` 与 `nuclei -t http/technologies/waf-detect/` 核对。

## 2. 噪声预算（开工前定，写进任务书）

| 项 | 互联网侧起步 | 内网侧起步 |
| --- | --- | --- |
| 请求速率 | `nuclei -rl 20 -c 10` | `gogo`/`fscan` 默认低噪声档 |
| 单资产重测次数 | ≤2 | ≤2 |
| 封禁阈值 | 同一目标累计 >3 次 → `abandoned` + `blocked=true` | 同阈值 |
| 账号锁定阈值 | `hydra -t 2`，同账号失败 5 次即停 | 同阈值 |

避免 DoS 类与改状态类模板（`nuclei` 默认 ignore `dos/local/fuzz/bruteforce`，别去掉）。

## 3. 针对性绕过（按指纹选，别乱撞）

1. **编码层**：URL 双重编码、Unicode/UTF-8 超长编码、分块传输（Transfer-Encoding: chunked）、参数污染 HPP；
2. **语法层**：大小写混淆、注释符 `/**/`、等价函数与编码、JSON/表单/ multipart 切换、HTTP/2 与 HTTP/1.1 差异；
3. **出口层**：降 `-rl 5 --delay 1s`、换 UA/正常浏览器头、用 `cn-proxy-pool` 单命令换出口（`curl --proxy` / `nuclei -proxy`，绝不改本机网络配置）；
4. **路径层**：CDN 前置时先找源站（见 `cloud-container-supply-chain`），绕过边缘 WAF；
5. **时序层**：把高噪声动作（目录爆破/口令喷洒）挪到低峰，少量多次。

## 4. EDR、日志与蜜罐识别

- 已控主机先判沙箱/蜜罐/监控：进程列表里的 EDR/Agent、审计与日志采集配置、`whoami`/`ip route`/挂载点是否异常规整、凭据是否为明显诱饵；发现疑似蜜罐立刻停横向，记入 `redteam_asset_test.test`。
- 载荷与持久化按演练规则评估：MSF/web_delivery、冰蝎/哥斯拉马、`suo5`/`chisel`/`frp` 隧道按实际可达性选，落地前先备份、优先可逆改动。

## 5. 落库与门禁

- 每次被封单独 `redteam_asset_test(status=blocked|abandoned, blocked=true, test=...)`，写清 WAF 指纹、触发路径、降速/绕过结果与剩余面。
- 有效的绕过请求配 `redteam_http_evidence_add` 原始报文 + `redteam_chain_add`（`tool` 写实跑命令）；通用手法用 `redteam_poc_add` 回填知识库。
- 收口后 `redteam_coverage_update(dimension=adversarial, status=covered|excluded|gap, evidence=防护指纹+限速/绕过结论+封禁统计)`。
