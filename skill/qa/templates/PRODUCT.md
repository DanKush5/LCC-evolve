# Product (<= 3000 chars; every local QA task reads this)
WHAT: <one paragraph: what the app is, who uses it, on what devices/OS, what "working" means>
USERS: <personas that matter, e.g. first-time player on a phone>
NEVER (blocker if broken):
- <e.g. a save loses data on load>
- <e.g. a number shown to the player changes with no visible cause>
SENSITIVE DATA and where it may live: <e.g. biometric templates: only encrypted, only in C:\ProgramData\X\vault, readable by SYSTEM only>
WORDS AND TONE: <vocabulary, e.g. medieval settlement terms; no web-form words>
TARGETS: <viewports / OS versions / browsers>
OUT OF SCOPE: <what not to test or report>
