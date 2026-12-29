# تشغيل Ollama البعيد مع وكيل Codex

يشغل التطبيق وعمليات `codex app-server` والأدوات على سيرفر Frappe. يعمل النموذج على سيرفر Ollama البعيد. لا يتطلب ذلك تثبيت Ollama على سيرفر Frappe.

أضف إلى ملف بيئة **خدمة التطبيق**:

```dotenv
OLLAMA_BASE_URL=https://ollama.alazab.com
OLLAMA_AUTH_USER=codex
OLLAMA_AUTH_PASS=<the-current-gateway-password>
OLLAMA_TEST_TIMEOUT_SECONDS=300
OLLAMA_CODEX_HOME=/home/frappe/.codex-ollama
```

المهلة الافتراضية 300 ثانية، وقيمتها المسموح بها 10–900 ثانية صحيحة. تُشارك بين اختبار النص واستدعاء الأداة، ولا تشمل طلبات جرد النماذج والقدرات (حتى 15 ثانية لكل طلب). مهلة بوابة Rust تزيد 40 ثانية لتغطي ذلك. اضبط مهلة Reverse Proxy لمسار API بما يتناسب معها إن كانت أقل، دون تعديل إعدادات Ollama. لا تغير هذه القيمة مهلة جلسة Codex الفعلية.

يدعم الاتصال كذلك `OLLAMA_API_KEY` لمصادقة Bearer، أو `OLLAMA_AUTHORIZATION` لترويسة كاملة؛ أولوية الترويسة الكاملة ثم Basic ثم Bearer. تبقى القيم في بيئة الخادم. ملف TOML يحفظ اسم متغير الترويسة فقط.

بعد بناء النسخة وتحديث الخدمة، يظهر حساب **Ollama** مستقلًا عند ضبط `OLLAMA_BASE_URL`، حتى عند تعريف الحسابات الحالية عبر `CODEX_WEBUI_PROFILES_JSON`. لا يتغير الحساب الافتراضي ولا ملفات OpenAI أو Foundry.

من الإعدادات ← إعداد Codex، بحساب المدير أو المالك:

1. اكتشف النماذج الموجودة فعليًا على الخادم.
2. اختر النموذج المثبت صراحةً ثم اختبر النص والأدوات. يُستخدم `/api/show` لفحص القدرات و`/v1/responses` لاختبار النص المطابق `OK` واستدعاء دالة وهمية آمنة دون تنفيذها. تظهر مدة النص والإجمالي في الواجهة. النموذج الذي ينجح في النص فقط لا يُعتمد كوكيل Codex.
3. احفظ ملف التشغيل. يعيد الخادم اختبار النص والأداة قبل الحفظ؛ يرفض النموذج الذي لا يدعم الأدوات أو لا يجتاز اختبار الاستدعاء حتى عند استدعاء PUT مباشرة.
4. اختر حساب Ollama وافتح محادثة جديدة. إذا سبق تشغيل هذا الحساب قبل تغيير إعداداته، أوقف عمليته من قسم العمليات بعد انتهاء عمله ثم افتح جلسة جديدة كي تُقرأ الإعدادات الجديدة. إعادة تشغيل البوابة مع handoff قد تُبقي عملية Codex القديمة.

يمكن تنفيذ الفحص من الخادم أيضًا:

```bash
node --env-file=.env scripts/ollama-runtime.mjs catalog
MODEL=granite4:micro # مثال فقط: استبدله باسم مثبت في catalog
node --env-file=.env scripts/ollama-runtime.mjs probe "$MODEL"
# تابع فقط عند agentReady=true
node --env-file=.env scripts/ollama-runtime.mjs setup "$MODEL"
```

اختبار النص واستدعاء الأداة الاصطناعية لا يثبت وحده توافق البث أو اكتمال دورة أدوات Codex الحقيقية. تحقق على السيرفر من محادثة جديدة تطلب قراءة ملف تجريبي ثم تعديل ملف تجريبي وتشغيله. لا يُنشر هذا التغيير تلقائيًا.

ملف `~/.codex-ollama/config.toml` مستقل. إذا توفر مجلد `sites` داخل `FRAPPE_BENCH_PATH` (أو `/home/frappe/frappe-bench` افتراضيًا)، يُسجل خادم Frappe MCP تلقائيًا. ويمكن إضافة إعدادات MCP أخرى؛ يحافظ حفظ Ollama اللاحق على كل إعدادات MCP والمحتوى الواقع بعد القسم المُدار. يرفض استبدال ملف إعداد غير موسوم أو تعديل يدوي داخل القسم المُدار.

## ملف التعريف الموحد على كل الخوادم

بيانات الاتصال المشتركة في مسار واحد على كل خادم: `/etc/alazab/ollama.env` (`OLLAMA_BASE_URL` و`OPENAI_BASE_URL` و`OLLAMA_API_KEY`). أنشئه بالسكربت، فهو يقرأ المفتاح بصمت ويتحقق منه قبل الكتابة:

```bash
sudo bash deploy/scripts/install-ollama-profile.sh
```

الصلاحية الافتراضية `0644` (فريق موثوق)؛ للتشديد: `sudo MODE=0640 GROUP=alazab FORCE=1 bash deploy/scripts/install-ollama-profile.sh`. خدمة `az-codex` تحمله عبر `EnvironmentFile=-/etc/alazab/ollama.env` وقيمه تتقدم على `.env` التطبيق. للأوامر اليدوية: `node --env-file=/etc/alazab/ollama.env scripts/ollama-runtime.mjs catalog`. أبقِ `OLLAMA_CODEX_HOME` في `.env` التطبيق لأنه خاص بمستخدم الخادم. لا تضع في الملف المشترك `OLLAMA_AUTH_USER/PASS` مع المفتاح، فـ Basic تتقدم على Bearer.

## ضبط خادم Ollama نفسه

السياق الافتراضي (4096) صغير على Codex. طبّق على خادم Ollama:

```bash
sudo mkdir -p /etc/systemd/system/ollama.service.d
sudo cp deploy/ollama-host/ollama-override.conf /etc/systemd/system/ollama.service.d/override.conf
sudo systemctl daemon-reload && sudo systemctl restart ollama
```

وأضف إعدادات البث من `deploy/ollama-host/nginx-streaming.conf.example` إلى Nginx (تعطيل `proxy_buffering`، مهلات 900 ثانية، الإبقاء على ترويسة Host).

