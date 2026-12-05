# Blendr relay (Cloudflare Worker)
1. npm i -g wrangler && wrangler login
2. In this folder: wrangler deploy
3. Copy the https://blendr-relay.<you>.workers.dev address.
4. Open blendr-studio.html > MCP tab, paste it (or any other relay URL) and press Connect.
5. Give Claude the URL shown after connecting (ends in /s/<secret>/mcp).
Keep only ONE Blendr tab connected per secret, or the tabs will kick each other off.
