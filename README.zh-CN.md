<p align="center">
  <img src="docs/banner.svg" alt="dsh-purge" width="720">
</p>

<h1 align="center">dsh-purge（中文文档）</h1>

> 完整中文说明请直接看 **[README.md](README.md)**，英文版见 **[README.en.md](README.en.md)**。
> 本文件只为兼容旧链接保留。

- 发布版本 `v1.1.88`：目标 `dsh 0.4.0-rc.1`（保留 `0.3.0-rc.4` 兼容，`>=0.3.0-rc.4 <0.5.0-0`），Node.js ≥ 18
- 推荐安装：DSH「插件 → 发现 → 添加索引源」粘贴 `https://zxeb.github.io/dsh-purge/index.json`，安装 **dsh-purge**
- 装完重启宿主 → 会话标题旁点 **dsh-purge → 清洗 → 应用** → 自动重启后新开对话生效
- 适配细节：[ADAPTATION-NOTES.md](ADAPTATION-NOTES.md)

```sh
# 从 GitHub Release 安装（桌面端把 web 换成 desktop；也可直接粘贴同一 tarball 链接）
dsh plugin --profile web add "https://github.com/ZXEB/dsh-purge/releases/download/v1.1.88/dsh-purge-1.1.88.tgz"
```
