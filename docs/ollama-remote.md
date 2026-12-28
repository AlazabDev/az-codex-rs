# تشغيل وكيل Codex على نماذج Ollama من سيرفر بعيد (ollama.alazab.com)

يضيف هذا الملف طريقة ثالثة بجانب `codex` (OpenAI) و`azcodex` (Foundry):
وكيل Codex نفسه يعمل على سيرفر التطبيق، بينما **النموذج** يعمل على سيرفر Ollama البعيد
عبر بوابة Nginx بمصادقة Basic Auth.

```
المتصفح ── codex-webui (az-oci) ── codex app-server ──HTTPS + Basic──> ollama.alazab.com ── Ollama :11434
```

> تطبيق AzCodex (TanStack) على GitHub يحتوي أصلًا تكامل Ollama للمحادثات العادية. هذه الأداة
> مخصصة لوكيل Codex (الأوامر وتعديل الملفات) داخل codex-webui، وتستعمل **نفس متغيرات البيئة**
> (`OLLAMA_BASE_URL`, `OLLAMA_AUTH_USER`, `OLLAMA_AUTH_PASS`, `OLLAMA_API_KEY`).

## ١) على سيرفر Ollama (مرة واحدة)

```bash
sudo mkdir -p /etc/systemd/system/ollama.service.d
sudo cp deploy/ollama-host/ollama-override.conf /etc/systemd/system/ollama.service.d/override.conf
sudo systemctl daemon-reload && sudo systemctl restart ollama
ollama ps        # بعد تشغيل نموذج: يجب أن يظهر CONTEXT = 32768
```

وفي Nginx راجع `deploy/ollama-host/nginx-streaming.conf.example` وطبّق فقط الأسطر الجديدة
(إيقاف الـ buffering ومهلات 900 ثانية وحجم الطلب)، ثم `sudo nginx -t && sudo systemctl reload nginx`.
**اترك `proxy_set_header Host 127.0.0.1:11434;` كما هو.**

## ٢) على سيرفر التطبيق

```bash
cd ~/az-codex
export OLLAMA_AUTH_USER=azureuser
read -rs OLLAMA_AUTH_PASS && export OLLAMA_AUTH_PASS      # اكتب كلمة المرور؛ لا تظهر ولا تُحفظ في التاريخ
export OLLAMA_MODEL=gpt-oss:20b                           # اختياري، هذه هي القيمة الافتراضية

node scripts/ollama-remote.mjs setup       # ينشئ ~/.ollama-codex/config.toml و ollama.env (صلاحيات 600)
node scripts/ollama-remote.mjs doctor      # فحوص حقيقية على البوابة
```

يفحص `doctor` بالترتيب: صحة الإعداد، إصدار Ollama (يلزم 0.13.3 فأحدث لـ `/v1/responses`)، قائمة النماذج،
وجود النموذج، قدرة الأدوات `tools` (بدونها لا يستطيع Codex تنفيذ أوامر)، توليد حقيقي بالبث عبر `/v1/responses`
مع الزمن، وطول السياق الفعلي. المخرجات `OK/WARN/FAIL`، ولا يطبع أسرارًا ولا نصوص أخطاء الخادم.

## ٣) الاستعمال

**من الطرفية:**

```bash
node scripts/ollama-remote.mjs run                 # codex على النموذج البعيد (مع تمرير أي وسائط لـ codex)
# اختصار اختياري:  alias ollamacodex='node ~/az-codex/scripts/ollama-remote.mjs run'
```

**من الواجهة (codex-webui):**

```bash
node scripts/ollama-remote.mjs webui --env-file ~/az-codex/.env
sudo systemctl restart az-codex        # أو: codex-webui restart
```

يعدّل الأمر سطر `CODEX_WEBUI_PROFILES_JSON` في ملف البيئة (يضيف ملف تعريف `ollama` ويُبقي الباقي)
ويضع `OLLAMA_AUTHORIZATION` في الملف نفسه، مع نسخة احتياطية `.env.bak-*` بصلاحيات 600.
إن كان الإنتاج يقرأ ملفًا آخر (مثل `/etc/az-codex/production.env`) فمرّره في `--env-file`.
وإن كنت تستعمل `codex-webui.yml` فاستعمل `--yaml PATH` وأضف `OLLAMA_AUTHORIZATION` من
`~/.ollama-codex/ollama.env` إلى بيئة الخدمة. بعد إعادة التشغيل اختر ملف التعريف **Ollama** من الواجهة.

## متغيرات البيئة

| المتغير | الافتراضي | ملاحظات |
| --- | --- | --- |
| `OLLAMA_BASE_URL` | `https://ollama.alazab.com` | جذر الخادم (يقبل `/v1` في النهاية). https فقط عدا localhost |
| `OLLAMA_AUTH_USER` / `OLLAMA_AUTH_PASS` | فارغ | Basic Auth؛ زوج ناقص = خطأ، ولها الأولوية على المفتاح |
| `OLLAMA_API_KEY` | فارغ | بديل Bearer لبوابات أخرى |
| `OLLAMA_MODEL` | `gpt-oss:20b` | اسم النموذج كما في `ollama list` |
| `OLLAMA_CONTEXT_WINDOW` | `32768` | ما يفترضه Codex. **يجب أن يطابقه الخادم** (انظر ١) |
| `OLLAMA_TEST_TIMEOUT_SECONDS` | `300` | مهلة اختبار التوليد، 15–900 |
| `OLLAMA_CODEX_HOME` | `~/.ollama-codex` | مجلد إعداد Codex المستقل لهذا الوضع |

## الأمان

- كلمة المرور لا تُكتب في `config.toml`؛ يقرأ Codex ترويسة `Authorization` من متغير البيئة `OLLAMA_AUTHORIZATION`.
- الملفات التي فيها السر (`ollama.env`، ملف البيئة، النسخ الاحتياطية) صلاحياتها 600.
- لا تُتّبع التحويلات (redirect) كي لا تُرسَل بيانات الدخول إلى مضيف آخر.
- الأفضل تقييد Nginx بعنوان سيرفر التطبيق (`allow`/`deny`) وتدوير كلمة المرور إن ظهرت في أي سجل.
- وكيل Codex يستطيع تنفيذ أوامر على سيرفر التطبيق مهما كان النموذج؛ تعليمات الأمان في الواجهة لم تتغير.

## حدود يجب معرفتها

- **السرعة:** سيرفر Ollama الموصوف في الاختبارات السابقة بلا GPU (16 معالجًا و62GiB). `gpt-oss:20b` احتاج نحو
  36 ثانية لإجابة قصيرة جدًا، و Codex يرسل في كل دورة موجّهًا طويلًا. توقّع دورات بطيئة (دقائق) على CPU،
  وجرّب نموذجًا أصغر وقِس زمنه بـ `doctor --model NAME` قبل اعتماده.
- **جودة الأدوات:** النموذج الذي يقبل `tools` لا يعني أنه ينفّذها جيدًا. نجاح `doctor` يثبت الاتصال والتوليد،
  ولا يثبت قدرة النموذج على تعديل مشروع حقيقي.
- **لم يُختبر هنا:** الاتصال الفعلي بـ `ollama.alazab.com` ولا تشغيل Codex الحقيقي؛ الاختبارات الآلية
  تستعمل خادمًا مزيّفًا يقلّد البوابة. أول دورة حقيقية هي الاختبار النهائي (راجع سجل الخطأ إن ظهر رفض 400 للأدوات،
  فقد يلزم تحديث Ollama).

## الاختبار

```bash
node --test scripts/ollama-remote.test.mjs
```
