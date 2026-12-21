# بهبود Computer Use در DSH برای ویندوز

**5.0.1 Preview** پروژه‌ای مستقل از سوی جامعهٔ کاربران است که امکان آزمایش زودهنگام بهبودهای قابلیت داخلی Computer Use در DeepSeek Harness را فراهم می‌کند. مدیریت مجوزهای برنامه، پنجره‌ها و پیش‌نمایش زنده بر عهدهٔ DSH است. می‌توانید کنترل را به دست بگیرید، آخرین اقدام را بررسی کنید و متن را از آخرین تصویر پنجرهٔ مجاز بخوانید.

[English](README.md) · [中文](README.zh.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Español](README.es.md) · [Português](README.pt.md) · [العربية](README.ar.md) · [Русский](README.ru.md) · فارسی

در [GitHub Releases](https://github.com/ltmroberthk915/dsh-computer-use/releases) زیر برچسب `v5.0.1` به دنبال `dsh-codex-style-computer-use-5.0.1.tgz` بگردید. اگر فایل در دسترس بود، پیش از نصب مقدار SHA-256 آن را بررسی کنید. نسخهٔ `dsh-codex-style-computer-use` در بازار ممکن است با نسخه‌هایی که برچسب‌های `next` و `latest` در [npm](https://www.npmjs.com/package/dsh-codex-style-computer-use?activeTab=versions) نشان می‌دهند تفاوت داشته باشد.

برای آزمایش نسخهٔ ۵، از یک بستهٔ تأییدشده در نمایه‌ای جداگانه با Windows x64 و DSH Desktop `0.3.0-rc.4` و Node.js 22 یا جدیدتر استفاده کنید. تنظیم `helperPath` مربوط به مؤلفهٔ قدیمی 4.0.5 را از نمایهٔ آزمایشی بردارید.

## انتخاب حالت

- حالت پیش‌فرض `desktopMode: enhanced` است. قابلیت داخلی Computer Use در DSH را در همان نمایه فعال کنید و از عامل بخواهید اتصال را با `computer_ctrl {action:"backend"}` بررسی کند.
- مقدار پیش‌فرض `strictBackground: false` است. مقدار `true` ورودی سیستم و فعال‌سازی پنجره‌ها از طریق DSH را محدود می‌کند. برنامه همچنان می‌تواند خود به پیش‌زمینه بیاید.
- برای بازسازی تنظیمات آزمون مقایسه‌ای نسخهٔ ۵ هنگام ارتقا از 4.0.6، قابلیت داخلی Computer Use را در نمایه‌ای جداگانه غیرفعال کنید. `desktopMode: standalone` و `strictBackground: true` را صریحاً انتخاب کنید. `workerExe` را خالی بگذارید و DSH را دوباره راه‌اندازی کنید.

هنگام کنترل، **Ctrl+Esc** کار را متوقف می‌کند، **Ctrl+Alt+R** آن را از سر می‌گیرد و **Ctrl+Alt+Q** کنترل را در نوبت جاری پایان می‌دهد. اگر نتیجهٔ ذخیره مشخص نیست، رکورد را دوباره بخوانید و رسید ذخیره را بررسی کنید. فرمان را دوباره نفرستید.

[نصب و مهاجرت به انگلیسی](README.md#install-and-migrate) · [راهنمای 4.0.6](https://github.com/ltmroberthk915/dsh-computer-use/blob/v4.0.6/README.fa.md) · [تغییرات](CHANGELOG.md) · [مجوز MIT](LICENSE)
