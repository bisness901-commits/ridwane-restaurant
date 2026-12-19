// ---------------------------------------------------------------------------
// i18n FR / AR — Ridwane Restaurant (Pilier 7 Mauritanie)
// Dictionnaire minimal : onglets, boutons principaux, statuts, moyens de
// paiement, libellés panier / commande. Le reste de l'interface reste en
// français tant qu'il n'est pas migré clé par clé.
// Usage : t('tabs.orders', lang) · dirFor(lang) -> 'rtl' | 'ltr'
// La langue choisie est persistée en localStorage ('dugout-lang').
// ---------------------------------------------------------------------------

export const LANGS = ['fr', 'ar']
export const DEFAULT_LANG = 'fr'

const DICT = {
  fr: {
    'tabs.new': 'Nouvelle commande',
    'tabs.orders': 'Commandes',
    'tabs.kds': 'Écran Cuisine (KDS)',
    'tabs.hist': 'Historique',
    'tabs.stock': 'Stock Magasin',
    'tabs.kstock': 'Stock Cuisine',
    'tabs.stats': 'Statistiques',
    'tabs.menu': 'Menu & Produits',
    'tabs.qr': 'QR des tables',
    'tabs.credit': 'Crédit',
    'tabs.delivery': 'Livreurs',
    'tabs.closing': 'Clôture',
    'tabs.accounting': 'Comptabilité',
    'tabs.recipes': 'Recettes',
    'btn.pay': 'Payer',
    'btn.add': 'Ajouter',
    'btn.save': 'Enregistrer',
    'btn.cancel': 'Annuler',
    'btn.close': 'Fermer',
    'btn.refresh': 'Actualiser',
    'btn.lock': 'Verrouiller',
    'btn.back_menu': 'Retour au menu client',
    'btn.order': 'Commander',
    'btn.send': 'Envoyer',
    'btn.print': 'Imprimer',
    'btn.export_csv': 'Exporter CSV',
    'status.attente': 'Attente',
    'status.pret': 'Prêt',
    'status.servi': 'Servi',
    'status.annule': 'Annulé',
    'pay.bankily': 'Bankily',
    'pay.masrivi': 'Masrvi',
    'pay.sedad': 'Sedad',
    'pay.click': 'Click',
    'pay.especes': 'Espèces',
    'pay.credit': 'Crédit',
    'cart.title': 'Panier',
    'cart.total': 'Total',
    'cart.empty': 'Panier vide',
    'cart.table': 'Table',
    'order.title': 'Commande',
    'order.paid': 'Payé',
    'order.rest': 'Reste',
    'order.settled': 'Soldé',
    'common.loading': 'Chargement…',
    'common.search': 'Rechercher…',
    'common.amount': 'Montant (MRU)',
    'common.phone': 'Numéro du client',
    'common.name': 'Nom',
    'common.note': 'Note'
  },
  ar: {
    'tabs.new': 'طلب جديد',
    'tabs.orders': 'الطلبات',
    'tabs.kds': 'شاشة المطبخ',
    'tabs.hist': 'السجل',
    'tabs.stock': 'مخزون المتجر',
    'tabs.kstock': 'مخزون المطبخ',
    'tabs.stats': 'الإحصائيات',
    'tabs.menu': 'القائمة والمنتجات',
    'tabs.qr': 'رموز الطاولات',
    'tabs.credit': 'الدين',
    'tabs.delivery': 'التوصيل',
    'tabs.closing': 'إغلاق اليوم',
    'tabs.accounting': 'المحاسبة',
    'tabs.recipes': 'الوصفات',
    'btn.pay': 'ادفع',
    'btn.add': 'أضف',
    'btn.save': 'احفظ',
    'btn.cancel': 'إلغاء',
    'btn.close': 'أغلق',
    'btn.refresh': 'تحديث',
    'btn.lock': 'قفل',
    'btn.back_menu': 'عودة إلى قائمة الزبون',
    'btn.order': 'اطلب',
    'btn.send': 'أرسل',
    'btn.print': 'اطبع',
    'btn.export_csv': 'تصدير CSV',
    'status.attente': 'قيد الانتظار',
    'status.pret': 'جاهز',
    'status.servi': 'تم التقديم',
    'status.annule': 'ملغي',
    'pay.bankily': 'بانكيلي',
    'pay.masrivi': 'مصرفي',
    'pay.sedad': 'سداد',
    'pay.click': 'كليك',
    'pay.especes': 'نقدًا',
    'pay.credit': 'دين',
    'cart.title': 'السلة',
    'cart.total': 'المجموع',
    'cart.empty': 'السلة فارغة',
    'cart.table': 'الطاولة',
    'order.title': 'الطلب',
    'order.paid': 'المدفوع',
    'order.rest': 'المتبقي',
    'order.settled': 'مسدد',
    'common.loading': 'جارٍ التحميل…',
    'common.search': 'ابحث…',
    'common.amount': 'المبلغ (أوقية)',
    'common.phone': 'رقم الزبون',
    'common.name': 'الاسم',
    'common.note': 'ملاحظة'
  }
}

/** Traduction d'une clé ; repli sur le français puis sur la clé elle-même. */
export function t(key, lang = DEFAULT_LANG) {
  const l = LANGS.includes(lang) ? lang : DEFAULT_LANG
  return (DICT[l] && DICT[l][key]) || DICT.fr[key] || key
}

/** Direction d'écriture : 'rtl' pour l'arabe, 'ltr' sinon. */
export function dirFor(lang) {
  return lang === 'ar' ? 'rtl' : 'ltr'
}

export function getLang() {
  try {
    const v = window.localStorage.getItem('dugout-lang')
    return LANGS.includes(v) ? v : DEFAULT_LANG
  } catch {
    return DEFAULT_LANG
  }
}

export function setLang(lang) {
  const l = LANGS.includes(lang) ? lang : DEFAULT_LANG
  try {
    window.localStorage.setItem('dugout-lang', l)
  } catch {
    /* stockage indisponible */
  }
  try {
    document.documentElement.lang = l
    document.documentElement.dir = dirFor(l)
  } catch {
    /* pas de DOM */
  }
  try {
    window.dispatchEvent(new CustomEvent('dugout:lang', { detail: l }))
  } catch {
    /* pas de DOM */
  }
  return l
}
