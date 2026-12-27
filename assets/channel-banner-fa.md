![](tg://photo?id=ag_logo)

## acpbot

<aside>رابط تلگرام برای <strong>Google Antigravity CLI</strong> (<code>agy acp --stdio</code>). با Bun، grammY و SQLite نوشته شده و از پیام‌های Rich در Bot API 10.4 استفاده می‌کند.<cite>AhooraZen/acpbot</cite></aside>

اگر می‌خواهی روی سرور یا سیستم خودت از طریق تلگرام با Antigravity کار کنی، فایل بفرستی، دسترسی ابزارها را تایید کنی و خروجی را زنده ببینی، این پروژه برای همین ساخته شده.

---

### ◈ امکانات

- **استریم زنده در چت خصوصی:** خروجی با `sendRichMessageDraft` کم‌کم نشان داده می‌شود و موقع خطای `429` یا قطع شدن دوباره تنظیم می‌شود.
- **پیام‌های Rich تلگرام (Bot API 10.4):** جدول، باکس `<aside>`، بخش تاشو `<details>`، دکمه، فرمول ریاضی و راست‌به‌چپ (فارسی).
- **دستور `/steer` (یا `/s`):** اگر وسط کار خواستی مسیر پاسخ عوض شود، بدون زدن Stop همان لحظه دستور جدید را بفرست.
- **ارسال خروجی موقع Stop:** با زدن Stop هرچقدر متن و اطلاعات ابزار تا آن لحظه تولید شده فرستاده می‌شود.
- **پشتیبانی از گروه و تاپیک:** روی کلمه `acp` کار می‌کند، کلید مدل هر تاپیک جدا می‌ماند و وضعیت ابزارها در گروه هم به‌شکل Rich نمایش داده می‌شود.
- **مدیریت کارهای طولانی:** برای ساب‌ایجنت و swarm اگر بیش از ۳۰ ثانیه طول بکشد، وضعیت را می‌فرستد و با پیشرفت جدید ویرایش می‌کند.
- **فایل و آلبوم:** عکس، ویدیو، ویس و سند تا ۱۰ فایل در یک آلبوم؛ کارت تایید دسترسی و سوال‌های چندگزینه‌ای.
- **جستجوی مدل و effort:** دستورهایی مثل `/model neon` یا `/effort xhigh` روی مدل‌های سازگار.

---

### ⚙︎ ساختار فنی

| بخش | توضیح |
|:----|:------|
| اجرا | `Bun 1.5.0+`، `TypeScript`، `grammY` |
| پروتکل | `ACP` روی `agy acp --stdio` |
| ذخیره‌سازی | `SQLite` با `bun:sqlite` (حالت WAL) |
| بخش بومی (اختیاری) | `libbot_core.so` (Rust) با fallback روی TypeScript |
| کانتکست و سهمیه | محاسبه روی پنجره `512k` و نمایش سهمیه ۵ ساعته و هفتگی |
| دسترسی | فقط آیدی‌های عددی داخل `ALLOWED_USER_IDS` |

---

### ⌘ ابزارهای MCP داخلی

| ابزار | کار |
|:------|:----|
| `telegram_send_file` | ارسال فایل محلی به چت (عکس، ویدیو، PDF، صدا، ویس، سند) |
| `telegram_send_media_group` | ارسال ۲ تا ۱۰ فایل به‌صورت آلبوم |
| `telegram_send_rich_message` | ارسال پیام Rich مستقل (`markdown` / `html` / `blocks` + `media`) |
| `antigravity_get_usage` | خواندن سهمیه ۵ ساعته، هفتگی و زمان ریست |

---

<details open><summary>⌘ نصب و اجرا</summary>

```bash
git clone https://github.com/AhooraZen/acpbot.git
cd acpbot
bun install
cp .env.example .env
# TELEGRAM_BOT_TOKEN و ALLOWED_USER_IDS را در .env بگذار
./acpbot.sh start
```

دستورهای پس‌زمینه (`systemd --user` یا `setsid`):

```bash
./acpbot.sh status
./acpbot.sh restart
./acpbot.sh logs 100
./acpbot.sh stop
```

</details>

<details><summary>≡ دستورها</summary>

| دستور | کار |
|:------|:----|
| `/start` · `/help` | داشبورد و راهنما |
| `/status` · `/usage` | وضعیت نشست، مصرف `512k` و سهمیه اکانت |
| `/new [cwd]` · `/fork` | نشست جدید یا کپی از نشست فعلی |
| `/sessions [page\|query]` | لیست، جستجو و باز کردن نشست‌های CLI |
| `/resume <id-prefix>` | ادامه نشست با شروع شناسه |
| `/model [query]` | انتخاب یا جستجوی مدل |
| `/effort [level]` | تغییر سطح تفکر (`low` · `medium` · `high` · `xhigh`) |
| `/mode` · `/compact` | تغییر حالت اجرا و فشرده‌سازی کانتکست |
| `/steer <msg>` (`/s`) | تغییر مسیر نوبت در حال اجرا |
| `/stop` | متوقف کردن نوبت فعلی و ارسال خروجی تولیدشده |
| `/cwd [path]` (`cd`) | دیدن یا عوض کردن پوشه کاری |
| `/add_dir` · `/dirs` | اضافه یا پاک کردن پوشه‌های دسترسی دیگر |
| `/ls [subpath]` · `/send <path>` | دیدن فایل‌ها و ارسال فایل به تلگرام |
| `/env` · `/commands` | دیدن MCPها، پلاگین‌ها و دستورهای Antigravity |

هر دستور `/slash` دیگری مثل `/plan` یا `/goal` مستقیم به Antigravity می‌رود.

</details>

<details><summary>ℹ︎ پیش‌نیازها</summary>

- `Bun 1.5.0+` و `agy` نصب و لاگین‌شده روی `PATH`
- توکن ربات از `@BotFather` و آیدی عددی تلگرام در `ALLOWED_USER_IDS`
- اختیاری: `DEFAULT_CWD`، `TELEGRAM_API_ROOT`، `ACP_SANDBOX`، `ACP_SKIP_PERMISSIONS`، `BOT_CORE_LIB` و پراکسی (`ALL_PROXY` / `HTTP_PROXY` / `HTTPS_PROXY`)

</details>

<tg-button-row>
  <tg-button type="url" url="https://github.com/AhooraZen/acpbot" style="primary">GitHub</tg-button>
  <tg-button type="url" url="https://github.com/AhooraZen/acpbot/blob/main/README.fa.md">مستندات فارسی</tg-button>
  <tg-button type="copy_text" text="git clone https://github.com/AhooraZen/acpbot.git && cd acpbot && bun install && cp .env.example .env">کپی دستور نصب</tg-button>
</tg-button-row>

<footer>acpbot · آپدیت‌ها و تغییرات پروژه در همین کانال منتشر می‌شود · ==source-available==</footer>
