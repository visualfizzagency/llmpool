# LLMPool Tutorial Video Script — 2-Click Claude Code Setup (v0.2.3)

Format: real screen recording, Windows PC, zoom on cursor, Bangla voiceover
(Ayub Voice), burned captions off, ~60–75 seconds. Record AFTER v0.2.3 is
installed on the PC so the buttons shown are the real ones.
Upload to YouTube, then paste the link into `TUTORIAL_VIDEO_URL` in
`public/index.html` and rebuild — the Tutorial card in the app then embeds it.

| Time | Screen | Voiceover (Bangla) |
|---|---|---|
| 0:00–0:05 | Claude Code terminal replying to "hi" | "Claude Pro ছাড়াই Claude Code চলছে — মাসিক খরচ শূন্য। সেটআপ মাত্র দুই ক্লিক।" |
| 0:05–0:12 | Download LLMPool from the site, open the app; dashboard opens in browser | "প্রথমে LLMPool ডাউনলোড করে খুলুন। ড্যাশবোর্ড নিজে থেকেই ব্রাউজারে খুলবে।" |
| 0:12–0:20 | Click Connect tab; zoom on the two big buttons | "Connect ট্যাবে যান। এখানে দুটো বড় বাটন — এটাই পুরো সেটআপ।" |
| 0:20–0:30 | Press "1 · Connect Claude Code"; success message appears | "এক নম্বর বাটনে ক্লিক করুন। আপনার key আর address Claude Code-এর সেটিংসে নিজে থেকেই বসে যাবে — কোনো কপি-পেস্ট নেই, টার্মিনালে কমান্ড লেখা নেই।" |
| 0:30–0:38 | Press "2 · Open Claude Code"; PowerShell opens, Claude Code starts | "দুই নম্বর বাটনে ক্লিক করলেই Claude Code খুলে যাবে।" |
| 0:38–0:48 | First-launch prompts: custom API key → Yes; trust folder → Yes | "প্রথমবার দুটো প্রশ্ন আসবে — দুটোতেই Yes সিলেক্ট করুন।" |
| 0:48–0:58 | Type "hi", reply arrives; cut to LLMPool Home ticker naming the free model | "এবার hi লিখুন। উত্তর আসছে ফ্রি মডেল থেকে — LLMPool-এ দেখতেও পাবেন কোন মডেল উত্তর দিলো।" |
| 0:58–1:08 | Back to Connect screen; point at Tutorial card | "Claude Code ইনস্টল না থাকলে অ্যাপ নিজেই ইনস্টল কমান্ড দেখাবে। ডাউনলোড লিংক ডেসক্রিপশনে।" |
| 1:08–1:38 | **Claude Desktop app segment:** Connect screen → "Claude Desktop app · Code tab" card; then Claude Desktop: Help > Troubleshooting > Enable Developer Mode → restart app → Developer > Configure Third-Party Inference → provider **Gateway** → paste base URL `http://127.0.0.1:4141` and gateway API key using the card's Copy buttons → save → Code tab → type "hi" | "টার্মিনাল না চাইলে Claude Desktop অ্যাপের Code ট্যাবেও চলবে। Help থেকে Developer Mode চালু করে অ্যাপ রিস্টার্ট করুন, তারপর Developer মেনুতে Third-Party Inference-এ Gateway সিলেক্ট করে LLMPool-এর address আর key বসান — দুটোই Connect স্ক্রিনে Copy বাটনসহ আছে।" |
| 1:38–1:45 | Show Desktop Code tab reply + LLMPool ticker naming free model | "Desktop অ্যাপ settings.json পড়ে না, তাই এই আলাদা Gateway সেটআপটাই লাগবে। LLMPool খোলা রাখুন, উত্তর আসবে ফ্রি মডেল থেকে।" |

## Notes
- Honest hook only: "Claude Code plus free models" — never "Claude free" /
  never claim a paid Claude model is answering; the ticker names the real model.
- Show the real first-launch Yes/Yes prompts — that is where users got stuck.
- Claude Desktop segment: never show the real pool key on screen (blur/crop it);
  show the Copy buttons being used instead. State clearly Desktop does not read
  `~/.claude/settings.json` — the 2-click buttons configure terminal Claude Code only,
  Desktop needs Developer Mode → Configure Third-Party Inference → Gateway
  (base URL `http://127.0.0.1:4141`, gateway API key = pool key), then restart is
  required after enabling Developer Mode. Keep LLMPool running during the test.
- End screen: download link + subscribe comment pinned.
- Thumbnail: custom, "2 CLICKS" + Claude Code terminal + LLMPool logo.
