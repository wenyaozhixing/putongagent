# opencli 私有 adapter 副本

自建的 opencli 站点 adapter，可移植副本（opencli 官方包不含它们）。

安装到一台新机器 / 新数据根：

```bash
mkdir -p ~/.opencli/clis/bing ~/.opencli/clis/baidu
cp bing-search.js   ~/.opencli/clis/bing/search.js
cp baidu-search.js  ~/.opencli/clis/baidu/search.js
opencli list -f yaml | grep -E 'bing|baidu'
```

- 目录必须是 `~/.opencli/clis/<site>/<command>.js`，文件名 = 命令名（这里是 `search`）。
- `~/.opencli/clis/` 是用户私有目录，`npm i -g @jackwener/opencli` 升级不会覆盖。
- 站点记忆（`notes.md` / `endpoints.json` / `verify/`）写在 `~/.opencli/sites/<site>/`，不入池。
- 参数、限制与百度广告过滤的三类特征见 `knowledge/wiki/topics/opencli-search-adapters.md`。
