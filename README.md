# vb-meta

A Cloudflare Worker that returns the title and image of any public page, and keeps a small key/value store (save, list, restore) in the KV binding `SYNC`.

Deployed through Cloudflare Workers with Connect to Git: Cloudflare builds from this repository on every push.

The KV namespace binding `SYNC` is added in the Cloudflare dashboard (Settings, Bindings), not in this repository.
