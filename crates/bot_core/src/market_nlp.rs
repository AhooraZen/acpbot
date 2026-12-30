use regex::Regex;
use serde::Serialize;
use std::sync::LazyLock;

const PERSIAN_WORDS_PATTERN: &str = "(?:یکصد|دویست|سیصد|چهارصد|پانصد|پونصد|ششصد|شیشصد|هفتصد|هشتصد|نهصد|شانزده|شونزده|چهارده|پانزده|پونزده|دوازده|سیزده|یازده|هفده|هجده|هیجده|هژده|هشتده|نوزده|هفتاد|هشتاد|بیست|پنجاه|شصت|چهل|نود|صد|سی|ده|یکی|یک|یه|دو|سه|چهار|پنج|شش|شیش|هفت|هشت|نه|نیم|ربع)";

const HOISTED_UNIT_PATTERN: &str = "(?:استارز|استار|stars|star|گرم|کیلو|کیلوگرم|مثقال|مظنه|انس|تا|عدد|دونه|واحد|دلار|تتر|یورو|درهم|پوند|لیر|تومان|تومن)";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedAssetItem {
    pub item: &'static str,
    pub category: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_unit: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_crypto: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crypto_symbols: Option<&'static [&'static str]>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstantTriggerMatch {
    pub matched: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_crypto: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crypto_symbols: Option<&'static [&'static str]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub amount: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_query: Option<String>,
}

impl InstantTriggerMatch {
    #[must_use]
    pub const fn unmatched() -> Self {
        Self {
            matched: false,
            category: None,
            item: None,
            is_crypto: None,
            crypto_symbols: None,
            amount: None,
            unit_label: None,
            raw_query: None,
        }
    }

    const fn simple(category: &'static str, item: Option<&'static str>) -> Self {
        Self {
            matched: true,
            category: Some(category),
            item,
            is_crypto: None,
            crypto_symbols: None,
            amount: None,
            unit_label: None,
            raw_query: None,
        }
    }

    const fn crypto(symbols: &'static [&'static str]) -> Self {
        Self {
            matched: true,
            category: None,
            item: None,
            is_crypto: Some(true),
            crypto_symbols: Some(symbols),
            amount: None,
            unit_label: None,
            raw_query: None,
        }
    }
}

struct AssetPatternDef {
    item: &'static str,
    category: &'static str,
    is_crypto: Option<bool>,
    crypto_symbols: Option<&'static [&'static str]>,
    default_unit: &'static str,
    regex: Regex,
}

impl AssetPatternDef {
    fn to_resolved(&self) -> ResolvedAssetItem {
        ResolvedAssetItem {
            item: self.item,
            category: self.category,
            default_unit: Some(self.default_unit),
            is_crypto: self.is_crypto,
            crypto_symbols: self.crypto_symbols,
        }
    }
}

fn compile_static_regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("valid static market_nlp regex")
}

static ASCII_NUMBER_RE: LazyLock<Regex> =
    LazyLock::new(|| compile_static_regex(r"^[0-9]+(?:\.[0-9]+)?$"));

static FRAC_SCALE_RE: LazyLock<Regex> = LazyLock::new(|| {
    compile_static_regex(
        r"(?i)^(یک|یه|دو|سه|چهار|پنج|شش|شیش|هفت|هشت|نه|ده)\s+و\s+نیم\s*(هزار|میلیون|میلیارد|k|m|b)$",
    )
});

static SCALE_RE: LazyLock<Regex> = LazyLock::new(|| {
    compile_static_regex(r"(?i)^([0-9]+(?:\.[0-9]+)?)\s*(هزار|میلیون|میلیارد|k|m|b)$")
});

static SPLIT_TOKENS_RE: LazyLock<Regex> = LazyLock::new(|| compile_static_regex(r"\s+(?:و\s+)?"));

static BOT_PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| {
    compile_static_regex(
        r"(?i)^(?:[/!؟?#])?(?:خرابکار|خرابک|kharabkar|kharabk|خرابکاربات|خرابکار_بات|خرابک_بات)\s+",
    )
});

static STRIP_PUNCTUATION_RE: LazyLock<Regex> = LazyLock::new(|| compile_static_regex(r"[؟?؟!]"));

static CLEAN_PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| {
    compile_static_regex(
        r"^(?:سلام|درود|لطفا|لطفاً|بی\s*زحمت|ببخشید|میشه|قیمت|نرخ|آخرین\s+قیمت|آخرین\s+نرخ|استعلام|قیمت\s+لحظه\s*ای|قیمت\s+لحظه‌ای|نرخ\s+لحظه\s*ای|نرخ\s+لحظه‌ای|وضعیت|محاسبه|حساب\s+کن|چقدر\s+میشه|ارزش)\s+",
    )
});

static CLEAN_SUFFIX_RE: LazyLock<Regex> = LazyLock::new(|| {
    compile_static_regex(
        r"\s+(?:چنده|چند\s+شد|چند\s+شده|چند\s+است|چند\s+هست|چقدر\s+شد|چقدره|چقدر\s+شده|چقدر\s+است|چقدر\s+هست|چقدر\s+میشه|میشه|امروز|الان|لحظه\s*ای|لحظه‌ای|فعلی|رو\s+بگو|رو\s+بده|رو\s+اعلام\s+کن|بگو|بده|لطفا|لطفاً)$",
    )
});

static QUANTITY_HINT_RE: LazyLock<Regex> = LazyLock::new(|| {
    let num_token = format!(
        r"(?:(?:[0-9۰-۹/٫.,٬]+|{PERSIAN_WORDS_PATTERN})(?:\s+و\s+{PERSIAN_WORDS_PATTERN})*(?:\s+(?:هزار|میلیون|میلیارد))?)"
    );
    compile_static_regex(&num_token)
});

static HOISTED_PAT_A: LazyLock<Regex> = LazyLock::new(|| {
    let num_token = format!(
        r"(?:(?:[0-9۰-۹/٫.,٬]+|{PERSIAN_WORDS_PATTERN})(?:\s+و\s+{PERSIAN_WORDS_PATTERN})*(?:\s+(?:هزار|میلیون|میلیارد))?)"
    );
    let pat = format!(r"^({num_token})\s*({HOISTED_UNIT_PATTERN})?(?:\s*(?:از\s+)?(.*))?$");
    compile_static_regex(&pat)
});

static HOISTED_PAT_B: LazyLock<Regex> = LazyLock::new(|| {
    let num_token = format!(
        r"(?:(?:[0-9۰-۹/٫.,٬]+|{PERSIAN_WORDS_PATTERN})(?:\s+و\s+{PERSIAN_WORDS_PATTERN})*(?:\s+(?:هزار|میلیون|میلیارد))?)"
    );
    let pat = format!(r"^(.+?)\s+({num_token})\s*({HOISTED_UNIT_PATTERN})?$");
    compile_static_regex(&pat)
});

static STARS_UNIT_RE: LazyLock<Regex> =
    LazyLock::new(|| compile_static_regex(r"(?i)^(?:استارز?|stars?)$"));

static TELEGRAM_WORD_RE: LazyLock<Regex> =
    LazyLock::new(|| compile_static_regex(r"(?i)^(?:تلگرام|telegram)$"));

static STARS_ASSET_RE: LazyLock<Regex> = LazyLock::new(|| {
    compile_static_regex(
        r"(?i)^(?:استارز?|استار\s+تلگرام|استارز\s+تلگرام|تلگرام\s+استارز?|(?:telegram\s+|tg\s+)?stars?|star\s*price)$",
    )
});

static GOLD_OPTIONAL_RE: LazyLock<Regex> =
    LazyLock::new(|| compile_static_regex(r"^(?:طلا|طلای\s*۱۸|طلا\s*۱۸|gold)$"));

static ASSET_PATTERNS: LazyLock<Vec<AssetPatternDef>> = LazyLock::new(|| {
    vec![
        AssetPatternDef {
            item: "geram24",
            category: "gold",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "گرم",
            regex: compile_static_regex(
                r"^(?:طلا\s*۲۴|طلای\s*۲۴|طلا\s*۲۴\s*عیار|طلای\s*۲۴\s*عیار|۲۴\s*عیار)$",
            ),
        },
        AssetPatternDef {
            item: "geram18",
            category: "gold",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "گرم",
            regex: compile_static_regex(
                r"^(?:طلا|طلای\s*۱۸|طلا\s*۱۸|طلا\s*۱۸\s*عیار|طلای\s*۱۸\s*عیار|گرمی\s*۱۸|gold)$",
            ),
        },
        AssetPatternDef {
            item: "mesghal",
            category: "gold",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "مثقال",
            regex: compile_static_regex(r"^(?:مثقال|مظنه|مثقال\s*طلا|مظنه\s*طلا)$"),
        },
        AssetPatternDef {
            item: "gold_melted_wholesale",
            category: "gold",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "گرم",
            regex: compile_static_regex(r"^(?:آبشده|آب\s*شده|طلای\s*آبشده)$"),
        },
        AssetPatternDef {
            item: "ons",
            category: "gold",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "انس",
            regex: compile_static_regex(r"^(?:انس\s*طلا|انس\s*طلای\s*جهانی|انس\s*جهانی|ons)$"),
        },
        AssetPatternDef {
            item: "sekee",
            category: "gold",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "عدد",
            regex: compile_static_regex(r"^(?:سکه|سکه\s*امامی|امامی|sekee)$"),
        },
        AssetPatternDef {
            item: "sekeb",
            category: "gold",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "عدد",
            regex: compile_static_regex(r"^(?:سکه\s*بهار|سکه\s*بهار\s*آزادی|بهار\s*آزادی|بهار)$"),
        },
        AssetPatternDef {
            item: "nim",
            category: "gold",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "عدد",
            regex: compile_static_regex(r"^(?:نیم\s*سکه|نیم)$"),
        },
        AssetPatternDef {
            item: "rob",
            category: "gold",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "عدد",
            regex: compile_static_regex(r"^(?:ربع\s*سکه|ربع)$"),
        },
        AssetPatternDef {
            item: "gerami",
            category: "gold",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "عدد",
            regex: compile_static_regex(r"^(?:سکه\s*گرمی|گرمی)$"),
        },
        AssetPatternDef {
            item: "price_dollar_rl",
            category: "usd",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "دلار",
            regex: compile_static_regex(
                r"^(?:دلار|دلار\s*آمریکا|دلار\s*تهران|دلار\s*نقدی|usd|dollar)$",
            ),
        },
        AssetPatternDef {
            item: "crypto-tether-irr",
            category: "usd",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "تتر",
            regex: compile_static_regex(r"^(?:تتر|usdt|tether)$"),
        },
        AssetPatternDef {
            item: "price_eur",
            category: "usd",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "یورو",
            regex: compile_static_regex(r"^(?:یورو|eur|euro)$"),
        },
        AssetPatternDef {
            item: "price_aed",
            category: "usd",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "درهم",
            regex: compile_static_regex(r"^(?:درهم|درهم\s*امارات|aed|dirham)$"),
        },
        AssetPatternDef {
            item: "price_gbp",
            category: "usd",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "پوند",
            regex: compile_static_regex(r"^(?:پوند|پوند\s*انگلیس|gbp|pound)$"),
        },
        AssetPatternDef {
            item: "price_try",
            category: "usd",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "لیر",
            regex: compile_static_regex(r"^(?:لیر|لیر\s*ترکیه|try|lira)$"),
        },
        AssetPatternDef {
            item: "price_cad",
            category: "usd",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "دلار کانادا",
            regex: compile_static_regex(r"^(?:دلار\s*کانادا|cad)$"),
        },
        AssetPatternDef {
            item: "price_cny",
            category: "usd",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "یوان",
            regex: compile_static_regex(r"^(?:یوان|یوان\s*چین|cny|yuan)$"),
        },
        AssetPatternDef {
            item: "silver_999",
            category: "silver",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "گرم",
            regex: compile_static_regex(r"^(?:نقره|نقره\s*۹۹۹|silver)$"),
        },
        AssetPatternDef {
            item: "silver",
            category: "silver",
            is_crypto: None,
            crypto_symbols: None,
            default_unit: "انس",
            regex: compile_static_regex(r"^(?:انس\s*نقره)$"),
        },
        AssetPatternDef {
            item: "crypto-bitcoin",
            category: "crypto",
            is_crypto: Some(true),
            crypto_symbols: Some(&["BTC"]),
            default_unit: "بیت‌کوین",
            regex: compile_static_regex(r"^(?:بیتکوین|بیت\s*کوین|btc|bitcoin)$"),
        },
        AssetPatternDef {
            item: "crypto-ethereum",
            category: "crypto",
            is_crypto: Some(true),
            crypto_symbols: Some(&["ETH"]),
            default_unit: "اتریوم",
            regex: compile_static_regex(r"^(?:اتریوم|eth|ethereum)$"),
        },
        AssetPatternDef {
            item: "crypto-solana",
            category: "crypto",
            is_crypto: Some(true),
            crypto_symbols: Some(&["SOL"]),
            default_unit: "سولانا",
            regex: compile_static_regex(r"^(?:سولانا|sol|solana)$"),
        },
        AssetPatternDef {
            item: "crypto-the-open-network",
            category: "crypto",
            is_crypto: Some(true),
            crypto_symbols: Some(&["GRAM"]),
            default_unit: "گرام",
            regex: compile_static_regex(
                r"^(?:گرام|گرام\s*کوین|گرام‌کوین|gram|gramcoin|تون|تن|تون\s*کوین|تون‌کوین|ton|toncoin|the\s*open\s*network)$",
            ),
        },
        AssetPatternDef {
            item: "crypto-dogecoin",
            category: "crypto",
            is_crypto: Some(true),
            crypto_symbols: Some(&["DOGE"]),
            default_unit: "دوج",
            regex: compile_static_regex(r"^(?:دوج|دوج\s*کوین|doge|dogecoin)$"),
        },
        AssetPatternDef {
            item: "crypto-ripple",
            category: "crypto",
            is_crypto: Some(true),
            crypto_symbols: Some(&["XRP"]),
            default_unit: "ریپل",
            regex: compile_static_regex(r"^(?:ریپل|xrp|ripple)$"),
        },
        AssetPatternDef {
            item: "crypto-binance-coin",
            category: "crypto",
            is_crypto: Some(true),
            crypto_symbols: Some(&["BNB"]),
            default_unit: "بایننس‌کوین",
            regex: compile_static_regex(r"^(?:بایننس|بایننس\s*کوین|bnb)$"),
        },
        AssetPatternDef {
            item: "crypto-cardano",
            category: "crypto",
            is_crypto: Some(true),
            crypto_symbols: Some(&["ADA"]),
            default_unit: "کاردانو",
            regex: compile_static_regex(r"^(?:کاردانو|آدا|ada|cardano)$"),
        },
        AssetPatternDef {
            item: "crypto-avalanche",
            category: "crypto",
            is_crypto: Some(true),
            crypto_symbols: Some(&["AVAX"]),
            default_unit: "آوالانچ",
            regex: compile_static_regex(r"^(?:آوالانچ|avax|avalanche)$"),
        },
        AssetPatternDef {
            item: "crypto-tron",
            category: "crypto",
            is_crypto: Some(true),
            crypto_symbols: Some(&["TRX"]),
            default_unit: "ترون",
            regex: compile_static_regex(r"^(?:ترون|trx|tron)$"),
        },
        AssetPatternDef {
            item: "crypto-polkadot",
            category: "crypto",
            is_crypto: Some(true),
            crypto_symbols: Some(&["DOT"]),
            default_unit: "پولکادات",
            regex: compile_static_regex(r"^(?:پولکادات|دات|dot|polkadot)$"),
        },
        AssetPatternDef {
            item: "crypto-near",
            category: "crypto",
            is_crypto: Some(true),
            crypto_symbols: Some(&["NEAR"]),
            default_unit: "نیر",
            regex: compile_static_regex(r"^(?:نیر|نیر\s*پروتکل|near)$"),
        },
        AssetPatternDef {
            item: "crypto-shiba",
            category: "crypto",
            is_crypto: Some(true),
            crypto_symbols: Some(&["SHIB"]),
            default_unit: "شیبا",
            regex: compile_static_regex(r"^(?:شیبا|شیبا\s*اینو|shib|shiba)$"),
        },
        AssetPatternDef {
            item: "crypto-pepe",
            category: "crypto",
            is_crypto: Some(true),
            crypto_symbols: Some(&["PEPE"]),
            default_unit: "پپه",
            regex: compile_static_regex(r"^(?:پپه|پپه‌کوین|pepe)$"),
        },
        AssetPatternDef {
            item: "crypto-sui",
            category: "crypto",
            is_crypto: Some(true),
            crypto_symbols: Some(&["SUI"]),
            default_unit: "سویی",
            regex: compile_static_regex(r"^(?:سویی|sui)$"),
        },
        AssetPatternDef {
            item: "crypto-chainlink",
            category: "crypto",
            is_crypto: Some(true),
            crypto_symbols: Some(&["LINK"]),
            default_unit: "لینک",
            regex: compile_static_regex(r"^(?:چین‌لینک|لینک|link|chainlink)$"),
        },
    ]
});

enum TriggerRuleKind {
    Simple {
        category: &'static str,
        item: Option<&'static str>,
    },
    Crypto(&'static [&'static str]),
}

struct TriggerRule {
    regex: Regex,
    kind: TriggerRuleKind,
}

static PRE_QUANTITY_RULES: LazyLock<Vec<TriggerRule>> = LazyLock::new(|| {
    vec![
        TriggerRule {
            regex: compile_static_regex(r"(?i)^(نقره ۹۹۹|نقره 999|silver 999|silver_999)$"),
            kind: TriggerRuleKind::Simple {
                category: "silver",
                item: Some("silver_999"),
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(طلا|طلای ۱۸|طلا ۱۸|طلا ۱۸ عیار|طلای ۱۸ عیار|گرمی ۱۸|gold)$"),
            kind: TriggerRuleKind::Simple {
                category: "gold",
                item: Some("geram18"),
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(طلای ۲۴|طلا ۲۴|طلا ۲۴ عیار|طلای ۲۴ عیار)$"),
            kind: TriggerRuleKind::Simple {
                category: "gold",
                item: Some("geram24"),
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(مثقال|مظنه|مثقال طلا|مظنه طلا)$"),
            kind: TriggerRuleKind::Simple {
                category: "gold",
                item: Some("mesghal"),
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(انس|انس طلا|انس جهانی|انس طلا جهانی|ons)$"),
            kind: TriggerRuleKind::Simple {
                category: "gold",
                item: Some("ons"),
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(آبشده|آب شده|طلای آبشده|آبشده نقدی)$"),
            kind: TriggerRuleKind::Simple {
                category: "gold",
                item: Some("gold_melted_wholesale"),
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(سکه|سکه امامی|امامی|sekee)$"),
            kind: TriggerRuleKind::Simple {
                category: "gold",
                item: Some("sekee"),
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(سکه بهار|سکه بهار آزادی|بهار آزادی|بهار)$"),
            kind: TriggerRuleKind::Simple {
                category: "gold",
                item: Some("sekeb"),
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(نیم سکه|نیم|سکه نیم)$"),
            kind: TriggerRuleKind::Simple {
                category: "gold",
                item: Some("nim"),
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(ربع سکه|ربع|سکه ربع)$"),
            kind: TriggerRuleKind::Simple {
                category: "gold",
                item: Some("rob"),
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(سکه گرمی|گرمی)$"),
            kind: TriggerRuleKind::Simple {
                category: "gold",
                item: Some("gerami"),
            },
        },
        TriggerRule {
            regex: compile_static_regex(
                r"^(?:استار|استارز|استار\s+تلگرام|استارز\s+تلگرام|تلگرام\s+استار|تلگرام\s+استارز|telegram\s+stars?|tg\s+stars?|stars?|star\s+price)$",
            ),
            kind: TriggerRuleKind::Simple {
                category: "stars",
                item: Some("stars"),
            },
        },
    ]
});

static POST_QUANTITY_RULES: LazyLock<Vec<TriggerRule>> = LazyLock::new(|| {
    vec![
        TriggerRule {
            regex: compile_static_regex(
                r"^(دلار|دلار آمریکا|دلار تهران|دلار نقدی|دلار هرات|دلار سلیمانیه|دلار صرافی|دلار سنا|usd|dollar)$",
            ),
            kind: TriggerRuleKind::Simple {
                category: "usd",
                item: Some("price_dollar_rl"),
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(تتر|تتر امروز|usdt|tether)$"),
            kind: TriggerRuleKind::Simple {
                category: "usd",
                item: Some("crypto-tether-irr"),
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(یورو|eur|euro)$"),
            kind: TriggerRuleKind::Simple {
                category: "usd",
                item: Some("price_eur"),
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(درهم|درهم امارات|aed|dirham)$"),
            kind: TriggerRuleKind::Simple {
                category: "usd",
                item: Some("price_aed"),
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(پوند|پوند انگلیس|gbp|pound)$"),
            kind: TriggerRuleKind::Simple {
                category: "usd",
                item: Some("price_gbp"),
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(لیر|لیر ترکیه|try|lira)$"),
            kind: TriggerRuleKind::Simple {
                category: "usd",
                item: Some("price_try"),
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(دلار کانادا|cad)$"),
            kind: TriggerRuleKind::Simple {
                category: "usd",
                item: Some("price_cad"),
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(یوان|یوان چین|cny|yuan)$"),
            kind: TriggerRuleKind::Simple {
                category: "usd",
                item: Some("price_cny"),
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(ارز|ارزها|قیمت ارز|قیمت ارزها|نرخ ارز)$"),
            kind: TriggerRuleKind::Simple {
                category: "usd",
                item: None,
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(سکه ها|سکه و طلا|طلا و سکه|نرخ طلا)$"),
            kind: TriggerRuleKind::Simple {
                category: "gold",
                item: None,
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(نقره|انس نقره|silver)$"),
            kind: TriggerRuleKind::Simple {
                category: "silver",
                item: None,
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(بازار|تابلو|قیمت بازار|نرخ بازار|قیمت ها|نرخ ها)$"),
            kind: TriggerRuleKind::Simple {
                category: "all",
                item: None,
            },
        },
        TriggerRule {
            regex: compile_static_regex(r"^(بیتکوین|بیت\s*کوین|btc|bitcoin)$"),
            kind: TriggerRuleKind::Crypto(&["BTC"]),
        },
        TriggerRule {
            regex: compile_static_regex(r"^(اتریوم|eth|ethereum)$"),
            kind: TriggerRuleKind::Crypto(&["ETH"]),
        },
        TriggerRule {
            regex: compile_static_regex(r"^(سولانا|سول|sol|solana)$"),
            kind: TriggerRuleKind::Crypto(&["SOL"]),
        },
        TriggerRule {
            regex: compile_static_regex(
                r"^(گرام|گرام\s*کوین|گرام‌کوین|gram|gramcoin|تون|تن|تون\s*کوین|تون‌کوین|ton|toncoin|the\s*open\s*network)$",
            ),
            kind: TriggerRuleKind::Crypto(&["GRAM"]),
        },
        TriggerRule {
            regex: compile_static_regex(r"^(دوج|دوج\s*کوین|doge|dogecoin)$"),
            kind: TriggerRuleKind::Crypto(&["DOGE"]),
        },
        TriggerRule {
            regex: compile_static_regex(r"^(ریپل|xrp|ripple)$"),
            kind: TriggerRuleKind::Crypto(&["XRP"]),
        },
        TriggerRule {
            regex: compile_static_regex(
                r"^(بایننس|بایننس\s*کوین|بی\s*ان\s*بی|bnb|binance\s*coin)$",
            ),
            kind: TriggerRuleKind::Crypto(&["BNB"]),
        },
        TriggerRule {
            regex: compile_static_regex(r"^(کاردانو|آدا|ada|cardano)$"),
            kind: TriggerRuleKind::Crypto(&["ADA"]),
        },
        TriggerRule {
            regex: compile_static_regex(r"^(آوالانچ|اوکس|avax|avalanche)$"),
            kind: TriggerRuleKind::Crypto(&["AVAX"]),
        },
        TriggerRule {
            regex: compile_static_regex(r"^(ترون|trx|tron)$"),
            kind: TriggerRuleKind::Crypto(&["TRX"]),
        },
        TriggerRule {
            regex: compile_static_regex(r"^(پولکادات|دات|dot|polkadot)$"),
            kind: TriggerRuleKind::Crypto(&["DOT"]),
        },
        TriggerRule {
            regex: compile_static_regex(r"^(نیر|نیر\s*پروتکل|near|near\s*protocol)$"),
            kind: TriggerRuleKind::Crypto(&["NEAR"]),
        },
        TriggerRule {
            regex: compile_static_regex(r"^(شیبا|شیبا\s*اینو|shib|shiba|shiba\s*inu)$"),
            kind: TriggerRuleKind::Crypto(&["SHIB"]),
        },
        TriggerRule {
            regex: compile_static_regex(r"^(پپه|پپه‌کوین|پپه\s*کوین|pepe|pepecoin)$"),
            kind: TriggerRuleKind::Crypto(&["PEPE"]),
        },
        TriggerRule {
            regex: compile_static_regex(r"^(سویی|sui)$"),
            kind: TriggerRuleKind::Crypto(&["SUI"]),
        },
        TriggerRule {
            regex: compile_static_regex(r"^(چین‌لینک|چین\s*لینک|لینک|link|chainlink)$"),
            kind: TriggerRuleKind::Crypto(&["LINK"]),
        },
        TriggerRule {
            regex: compile_static_regex(
                r"^(کریپتو|ارز\s*دیجیتال|ارزهای\s*دیجیتال|رمز\s*ارز|رمز\s*ارزها|crypto)$",
            ),
            kind: TriggerRuleKind::Crypto(&[
                "BTC", "ETH", "SOL", "GRAM", "BNB", "DOGE", "XRP", "ADA", "SUI", "LINK",
            ]),
        },
    ]
});

fn word_base_value(word: &str) -> Option<f64> {
    match word {
        "یک" | "یه" => Some(1.5),
        "دو" => Some(2.5),
        "سه" => Some(3.5),
        "چهار" => Some(4.5),
        "پنج" => Some(5.5),
        "شش" | "شیش" => Some(6.5),
        "هفت" => Some(7.5),
        "هشت" => Some(8.5),
        "نه" => Some(9.5),
        "ده" => Some(10.5),
        _ => None,
    }
}

fn persian_word_value(word: &str) -> Option<f64> {
    match word {
        "یک" | "یه" | "یکی" => Some(1.0),
        "دو" => Some(2.0),
        "سه" => Some(3.0),
        "چهار" => Some(4.0),
        "پنج" => Some(5.0),
        "شش" | "شیش" => Some(6.0),
        "هفت" => Some(7.0),
        "هشت" => Some(8.0),
        "نه" => Some(9.0),
        "ده" => Some(10.0),
        "یازده" => Some(11.0),
        "دوازده" => Some(12.0),
        "سیزده" => Some(13.0),
        "چهارده" => Some(14.0),
        "پانزده" | "پونزده" => Some(15.0),
        "شانزده" | "شونزده" => Some(16.0),
        "هفده" => Some(17.0),
        "هشتده" | "هیجده" | "هژده" | "هجده" => Some(18.0),
        "نوزده" => Some(19.0),
        "بیست" => Some(20.0),
        "سی" => Some(30.0),
        "چهل" => Some(40.0),
        "پنجاه" => Some(50.0),
        "شصت" => Some(60.0),
        "هفتاد" => Some(70.0),
        "هشتاد" => Some(80.0),
        "نود" => Some(90.0),
        "صد" | "یکصد" => Some(100.0),
        "دویست" => Some(200.0),
        "سیصد" => Some(300.0),
        "چهارصد" => Some(400.0),
        "پانصد" | "پونصد" => Some(500.0),
        "ششصد" | "شیشصد" => Some(600.0),
        "هفتصد" => Some(700.0),
        "هشتصد" => Some(800.0),
        "نهصد" => Some(900.0),
        "هزار" => Some(1_000.0),
        "میلیون" => Some(1_000_000.0),
        "میلیارد" => Some(1_000_000_000.0),
        _ => None,
    }
}

fn scale_multiplier(mult: &str) -> Option<f64> {
    match mult {
        "هزار" | "k" | "K" => Some(1_000.0),
        "میلیون" | "m" | "M" => Some(1_000_000.0),
        "میلیارد" | "b" | "B" => Some(1_000_000_000.0),
        _ => None,
    }
}

fn normalize_persian_digits(input: &str) -> String {
    let trimmed = input.trim();
    let mut out = String::with_capacity(trimmed.len());
    for ch in trimmed.chars() {
        match ch {
            ',' | '٬' => {}
            '۰' | '٠' => out.push('0'),
            '۱' | '١' => out.push('1'),
            '۲' | '٢' => out.push('2'),
            '۳' | '٣' => out.push('3'),
            '۴' | '٤' => out.push('4'),
            '۵' | '٥' => out.push('5'),
            '۶' | '٦' => out.push('6'),
            '۷' | '٧' => out.push('7'),
            '۸' | '٨' => out.push('8'),
            '۹' | '٩' => out.push('9'),
            '٫' | '/' => out.push('.'),
            other => out.push(other),
        }
    }
    out
}

#[must_use]
pub fn parse_persian_number(input: &str) -> Option<f64> {
    if input.is_empty() {
        return None;
    }
    let s = normalize_persian_digits(input);

    if ASCII_NUMBER_RE.is_match(&s) {
        let val = s.parse::<f64>().ok()?;
        return val.is_finite().then_some(val);
    }

    match s.as_str() {
        "نیم" => return Some(0.5),
        "ربع" => return Some(0.25),
        "یک و نیم" | "یه و نیم" => return Some(1.5),
        "دو و نیم" => return Some(2.5),
        "سه و نیم" => return Some(3.5),
        "چهار و نیم" => return Some(4.5),
        "پنج و نیم" => return Some(5.5),
        _ => {}
    }

    if let Some(caps) = FRAC_SCALE_RE.captures(&s) {
        let base = caps
            .get(1)
            .and_then(|m| word_base_value(m.as_str()))
            .unwrap_or(1.5);
        if let Some(mult) = caps.get(2).and_then(|m| scale_multiplier(m.as_str())) {
            let val = base * mult;
            return val.is_finite().then_some(val);
        }
    }

    if let Some(caps) = SCALE_RE.captures(&s) {
        let base = caps.get(1).and_then(|m| m.as_str().parse::<f64>().ok())?;
        if let Some(mult) = caps.get(2).and_then(|m| scale_multiplier(m.as_str())) {
            let val = base * mult;
            return val.is_finite().then_some(val);
        }
    }

    let tokens: Vec<&str> = SPLIT_TOKENS_RE
        .split(&s)
        .filter(|t| !t.is_empty())
        .collect();
    if tokens.is_empty() {
        return None;
    }

    let mut total = 0.0_f64;
    let mut current = 0.0_f64;
    for token in tokens {
        let val = if let Some(v) = persian_word_value(token) {
            v
        } else if ASCII_NUMBER_RE.is_match(token) {
            token.parse::<f64>().ok().filter(|v| v.is_finite())?
        } else {
            return None;
        };

        if val == 1_000.0 || val == 1_000_000.0 || val == 1_000_000_000.0 {
            let factor = if current == 0.0 { 1.0 } else { current };
            current = factor * val;
            total += current;
            current = 0.0;
        } else {
            current += val;
        }
    }
    total += current;
    (total > 0.0 && total.is_finite()).then_some(total)
}

#[must_use]
pub fn resolve_asset_item(asset_part: &str, unit: Option<&str>) -> Option<ResolvedAssetItem> {
    let trimmed_asset = asset_part.trim();
    let unit = unit.filter(|u| !u.is_empty());

    if trimmed_asset.is_empty() {
        if let Some(u) = unit {
            if STARS_UNIT_RE.is_match(u) {
                return Some(ResolvedAssetItem {
                    item: "stars",
                    category: "stars",
                    default_unit: Some("استارز"),
                    is_crypto: None,
                    crypto_symbols: None,
                });
            }
            if let Some(pat) = ASSET_PATTERNS.iter().find(|p| p.regex.is_match(u)) {
                return Some(pat.to_resolved());
            }
        }
        return None;
    }

    if unit.is_some_and(|u| STARS_UNIT_RE.is_match(u)) && TELEGRAM_WORD_RE.is_match(trimmed_asset) {
        return Some(ResolvedAssetItem {
            item: "stars",
            category: "stars",
            default_unit: Some("استارز"),
            is_crypto: None,
            crypto_symbols: None,
        });
    }

    if STARS_ASSET_RE.is_match(trimmed_asset) {
        return Some(ResolvedAssetItem {
            item: "stars",
            category: "stars",
            default_unit: Some("استارز"),
            is_crypto: None,
            crypto_symbols: None,
        });
    }

    if matches!(unit, Some("مثقال" | "مظنه")) && GOLD_OPTIONAL_RE.is_match(trimmed_asset) {
        return Some(ResolvedAssetItem {
            item: "mesghal",
            category: "gold",
            default_unit: Some("مثقال"),
            is_crypto: Some(false),
            crypto_symbols: None,
        });
    }

    if unit == Some("انس") && GOLD_OPTIONAL_RE.is_match(trimmed_asset) {
        return Some(ResolvedAssetItem {
            item: "ons",
            category: "gold",
            default_unit: Some("انس"),
            is_crypto: Some(false),
            crypto_symbols: None,
        });
    }

    if let Some(pat) = ASSET_PATTERNS
        .iter()
        .find(|p| p.regex.is_match(trimmed_asset))
    {
        return Some(pat.to_resolved());
    }

    if let Some(u) = unit {
        let combined_owned = format!("{u} {trimmed_asset}");
        let combined = combined_owned.trim();
        if let Some(pat) = ASSET_PATTERNS.iter().find(|p| p.regex.is_match(combined)) {
            return Some(pat.to_resolved());
        }
    }

    None
}

fn build_quantity_match(
    raw_num: &str,
    unit: Option<&str>,
    asset_part: &str,
    clean_text: &str,
) -> Option<InstantTriggerMatch> {
    let parsed_amount = parse_persian_number(raw_num)?;
    if parsed_amount <= 0.0 || !parsed_amount.is_finite() {
        return None;
    }

    let final_amount = if matches!(unit, Some("کیلو" | "کیلوگرم")) {
        let scaled = parsed_amount * 1000.0;
        if !scaled.is_finite() {
            return None;
        }
        scaled
    } else {
        parsed_amount
    };

    let resolved = resolve_asset_item(asset_part, unit)?;
    let resolved_unit = match unit {
        Some("کیلو" | "کیلوگرم") => Some("گرم".to_string()),
        Some("تا") => resolved.default_unit.or(Some("تا")).map(str::to_string),
        Some(u) if !u.is_empty() => Some(u.to_string()),
        _ => resolved.default_unit.map(str::to_string),
    };

    Some(InstantTriggerMatch {
        matched: true,
        category: Some(resolved.category),
        item: Some(resolved.item),
        is_crypto: resolved.is_crypto,
        crypto_symbols: resolved.crypto_symbols,
        amount: Some(final_amount),
        unit_label: resolved_unit,
        raw_query: Some(clean_text.to_string()),
    })
}

#[must_use]
pub fn try_extract_quantity_and_asset(clean_text: &str) -> Option<InstantTriggerMatch> {
    let norm = clean_text.split_whitespace().collect::<Vec<_>>().join(" ");
    if !QUANTITY_HINT_RE.is_match(&norm) {
        return None;
    }

    if let Some(caps) = HOISTED_PAT_A.captures(&norm) {
        let raw_num = caps.get(1).map_or("", |m| m.as_str());
        let unit = caps.get(2).map(|m| m.as_str());
        let asset_part = caps.get(3).map_or("", |m| m.as_str().trim());
        if let Some(matched) = build_quantity_match(raw_num, unit, asset_part, clean_text) {
            return Some(matched);
        }
    }

    if let Some(caps) = HOISTED_PAT_B.captures(&norm) {
        let asset_part = caps.get(1).map_or("", |m| m.as_str().trim());
        let raw_num = caps.get(2).map_or("", |m| m.as_str());
        let unit = caps.get(3).map(|m| m.as_str());
        if let Some(matched) = build_quantity_match(raw_num, unit, asset_part, clean_text) {
            return Some(matched);
        }
    }

    None
}

fn eval_trigger_rules(rules: &[TriggerRule], text: &str) -> Option<InstantTriggerMatch> {
    rules.iter().find_map(|rule| {
        if !rule.regex.is_match(text) {
            return None;
        }
        Some(match rule.kind {
            TriggerRuleKind::Simple { category, item } => {
                InstantTriggerMatch::simple(category, item)
            }
            TriggerRuleKind::Crypto(symbols) => InstantTriggerMatch::crypto(symbols),
        })
    })
}

#[must_use]
pub fn match_instant_price_trigger(raw_text: &str) -> InstantTriggerMatch {
    let mut clean = raw_text.trim().to_lowercase();
    if let Some(first) = clean.chars().next() {
        if matches!(first, '/' | '!' | '؟' | '?' | '#') {
            clean = clean[first.len_utf8()..].to_string();
        }
    }

    clean = BOT_PREFIX_RE.replace(&clean, "").trim().to_string();
    clean = STRIP_PUNCTUATION_RE
        .replace_all(&clean, "")
        .trim()
        .to_string();

    for _ in 0..4 {
        let step1 = CLEAN_PREFIX_RE.replace(&clean, "");
        let step2 = CLEAN_SUFFIX_RE.replace(&step1, "");
        let next = step2.trim();
        if next == clean {
            break;
        }
        clean = next.to_string();
    }

    let word_count = clean.split_whitespace().count();
    if word_count == 0 || word_count > 7 {
        return InstantTriggerMatch::unmatched();
    }

    if let Some(matched) = eval_trigger_rules(&PRE_QUANTITY_RULES, &clean) {
        return matched;
    }

    if let Some(matched) = try_extract_quantity_and_asset(&clean) {
        if matched.matched {
            return matched;
        }
    }

    if let Some(matched) = eval_trigger_rules(&POST_QUANTITY_RULES, &clean) {
        return matched;
    }

    InstantTriggerMatch::unmatched()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_persian_number_digits_and_scales() {
        assert_eq!(parse_persian_number(""), None);
        assert_eq!(parse_persian_number("0"), Some(0.0));
        assert_eq!(parse_persian_number("۵"), Some(5.0));
        assert_eq!(parse_persian_number("۰.۵"), Some(0.5));
        assert_eq!(parse_persian_number("۱٬۲۵۰٫۵"), Some(1250.5));
        assert_eq!(parse_persian_number("نیم"), Some(0.5));
        assert_eq!(parse_persian_number("ربع"), Some(0.25));
        assert_eq!(parse_persian_number("یک و نیم"), Some(1.5));
        assert_eq!(parse_persian_number("دو و نیم میلیون"), Some(2_500_000.0));
        assert_eq!(parse_persian_number("500 هزار"), Some(500_000.0));
        assert_eq!(parse_persian_number("2.5m"), Some(2_500_000.0));
        assert_eq!(parse_persian_number("بیست و یک"), Some(21.0));
        assert_eq!(parse_persian_number("یکصد و هژده"), Some(118.0));
        assert_eq!(parse_persian_number("هزار"), Some(1000.0));
        assert_eq!(parse_persian_number("دو هزار و پانصد"), Some(2500.0));
        assert_eq!(parse_persian_number("abc"), None);
    }

    #[test]
    fn test_resolve_asset_item_variants() {
        let stars_only_unit = resolve_asset_item("", Some("stars"));
        assert_eq!(
            stars_only_unit.as_ref().map(|r| (r.item, r.category)),
            Some(("stars", "stars"))
        );

        let mesghal = resolve_asset_item("طلا", Some("مثقال"));
        assert_eq!(
            mesghal.as_ref().map(|r| (r.item, r.is_crypto)),
            Some(("mesghal", Some(false)))
        );

        let dollar = resolve_asset_item("آمریکا", Some("دلار"));
        assert_eq!(
            dollar.as_ref().map(|r| (r.item, r.category)),
            Some(("price_dollar_rl", "usd"))
        );

        let ton = resolve_asset_item("تون‌کوین", None);
        assert_eq!(
            ton.as_ref().map(|r| (r.item, r.crypto_symbols)),
            Some(("crypto-the-open-network", Some(["GRAM"].as_slice())))
        );

        assert_eq!(resolve_asset_item("", None), None);
    }

    #[test]
    fn test_match_instant_price_trigger_core_and_rejects() {
        let d = match_instant_price_trigger("قیمت دلار امروز چنده؟");
        assert!(d.matched);
        assert_eq!(d.item, Some("price_dollar_rl"));

        let q = match_instant_price_trigger("۵۰ تا استارز چنده");
        assert!(q.matched);
        assert_eq!(q.item, Some("stars"));
        assert_eq!(q.amount, Some(50.0));
        assert_eq!(q.unit_label.as_deref(), Some("استارز"));

        let kg = match_instant_price_trigger("2 کیلو طلا");
        assert!(kg.matched);
        assert_eq!(kg.item, Some("geram18"));
        assert_eq!(kg.amount, Some(2000.0));
        assert_eq!(kg.unit_label.as_deref(), Some("گرم"));

        let bot_prefixed = match_instant_price_trigger("/خرابکار بیت کوین چنده");
        assert!(bot_prefixed.matched);
        assert_eq!(bot_prefixed.crypto_symbols, Some(["BTC"].as_slice()));

        assert!(!match_instant_price_trigger("سلام چطوری؟").matched);
        assert!(!match_instant_price_trigger("الو دایی لطفا یه 21 پوند").matched);
        assert!(!match_instant_price_trigger("100 دلار میخواد حاجی").matched);
    }
}
