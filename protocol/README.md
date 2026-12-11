# Protocol checker from v0.1.0

This folder is the Python 3 checker that GitHub Marketplace release `v0.1.0` runs. The root `action.yml` on this branch is the Node 22 wire score. Tag `v0.1.0` still points at commit `b1bd52d7d8a2f41f021d7a789ea0168e3035f364`, where these two files lived at the repository root.

```bash
python3 protocol/mcp_wire_check.py --url https://example.com/mcp --json
```

`https://example.com/mcp` is a placeholder. The checker sends `initialize` and `tools/list` only. It does not send `tools/call`, a wallet, or a payment header.

Contact: contact@neomorphic.io
