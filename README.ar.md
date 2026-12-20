# تحسينات Computer Use في DSH على Windows

**5.0.0 Preview** مشروع مجتمعي مستقل يتيح تجربة تحسينات مبكرة لميزة Computer Use المدمجة في DeepSeek Harness. يدير DSH أذونات التطبيقات والنوافذ والمعاينة المباشرة. يمكنك استعادة التحكم والتحقق من آخر إجراء وقراءة النص من أحدث لقطة لنافذة مصرّح بها.

[English](README.md) · [中文](README.zh.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Español](README.es.md) · [Português](README.pt.md) · العربية · [Русский](README.ru.md) · [فارسی](README.fa.md)

ابحث عن `dsh-codex-style-computer-use-5.0.0.tgz` ضمن `v5.0.0` في [GitHub Releases](https://github.com/ltmroberthk915/dsh-computer-use/releases). إذا كان الملف متاحًا، فتحقّق من قيمة SHA-256 قبل التثبيت. قارن إصدار `dsh-codex-style-computer-use` في المتجر بما تشير إليه العلامتان `next` و`latest` على [npm](https://www.npmjs.com/package/dsh-codex-style-computer-use?activeTab=versions)، فقد تختلف الإصدارات.

لاختبار الإصدار 5.0، استخدم حزمة تم التحقق منها في ملف تعريف منفصل على Windows x64 مع DSH Desktop `0.3.0-rc.4` وNode.js 22 أو أحدث. أزل إعداد `helperPath` للمكوّن القديم 4.0.5 من ملف الاختبار.

## اختيار الوضع

- الوضع الافتراضي هو `desktopMode: enhanced`. فعّل ميزة Computer Use المدمجة في DSH في ملف التعريف نفسه واطلب من الوكيل فحص الاتصال باستخدام `computer_ctrl {action:"backend"}`.
- الإعداد الافتراضي هو `strictBackground: false`. تحدّ القيمة `true` من إدخال النظام وتنشيط النوافذ عبر DSH. وقد ينتقل التطبيق من تلقاء نفسه إلى المقدمة.
- لمطابقة إعدادات الاختبار المقارن للإصدار 5.0 عند الترقية من 4.0.6، عطّل ميزة Computer Use المدمجة في ملف تعريف منفصل. اختر صراحةً `desktopMode: standalone` و`strictBackground: true`. اترك `workerExe` فارغًا وأعد تشغيل DSH.

أثناء التحكم، يوقف **Ctrl+Esc** العمل مؤقتًا ويستأنفه **Ctrl+Alt+R** وينهي **Ctrl+Alt+Q** التحكم في الجولة الحالية. إذا لم تتضح نتيجة الحفظ، فاقرأ السجل مجددًا وتحقّق من إيصال الحفظ دون إعادة إرسال الأمر.

[التثبيت والانتقال بالإنجليزية](README.md#install-and-migrate) · [دليل 4.0.6](https://github.com/ltmroberthk915/dsh-computer-use/blob/v4.0.6/README.ar.md) · [سجل التغييرات](CHANGELOG.md) · [ترخيص MIT](LICENSE)
