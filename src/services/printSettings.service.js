import PrintSettingsRepo from '../repositories/printSettings.repository.js';

export const COMPANY_INFO_KEY = 'company_info';
export const PRINT_SETTINGS_KEY = 'print_settings';

export const ALLOWED_PAPER_SIZES = ['A4', 'A5', 'Letter', '80mm', '58mm'];
export const ALLOWED_ORIENTATIONS = ['portrait', 'landscape'];
export const ALLOWED_FOOTER_CODE_MODES = ['qr', 'barcode', 'off'];
export const ALLOWED_ALIGNMENTS = ['left', 'center', 'right'];
export const ALLOWED_FONT_FAMILIES = [
  'Arial, sans-serif',
  "'Segoe UI', Arial, sans-serif",
  "'Roboto', Arial, sans-serif",
  'Georgia, serif',
  "'Courier New', monospace",
];
export const MAX_LOGO_DATA_URI_LENGTH = 512 * 1024; // 512 KB

export const DOC_TYPE_TO_PROFILE = Object.freeze({
  bill: 'sale',
  bill_refund: 'sale',
  grn: 'cost',
  vendor_return: 'cost',
  wastage: 'cost',
  stock_adjustment: 'cost',
});

export const DEFAULT_COMPANY_INFO = {
  companyName: 'Your Company Name',
  address: {
    line1: '',
    line2: '',
    city: '',
    state: '',
    pincode: '',
    country: '',
  },
  contact: {
    phone: '',
    email: '',
    website: '',
  },
  registration: {
    gstin: '',
    pan: '',
    cin: '',
  },
  logo: {
    showLogo: false,
    sourceType: 'url',
    url: '',
    dataUri: '',
  },
};

export const DEFAULT_PRINT_SETTINGS = {
  version: 1,
  page: {
    paperSize: 'A4',
    orientation: 'portrait',
    marginsMm: {
      top: 12,
      right: 12,
      bottom: 12,
      left: 12,
    },
  },
  appearance: {
    fontFamily: "'Segoe UI', Arial, sans-serif",
    fontSizePx: 12,
    lineHeight: 1.45,
    alignment: 'left',
    headerColor: '#1e3a8a',
    accentColor: '#334155',
    showToolbarHeader: true,
  },
  profiles: {
    sale: {
      page: {
        paperSize: 'A4',
        orientation: 'portrait',
        marginsMm: { top: 12, right: 12, bottom: 12, left: 12 },
      },
      appearance: {
        fontFamily: "'Segoe UI', Arial, sans-serif",
        fontSizePx: 12,
        lineHeight: 1.45,
        alignment: 'left',
        headerColor: '#1e3a8a',
        accentColor: '#334155',
        showToolbarHeader: true,
      },
    },
    cost: {
      page: {
        paperSize: 'A4',
        orientation: 'portrait',
        marginsMm: { top: 12, right: 12, bottom: 12, left: 12 },
      },
      appearance: {
        fontFamily: "'Segoe UI', Arial, sans-serif",
        fontSizePx: 12,
        lineHeight: 1.45,
        alignment: 'left',
        headerColor: '#1e3a8a',
        accentColor: '#334155',
        showToolbarHeader: true,
      },
    },
  },
  documents: {
    bill: {
      headerTitle: 'BILL / INVOICE',
      headerSubtitle: '',
      footerText: 'Thank you for your business!',
      termsAndConditions: 'Goods once sold will not be taken back without valid bill.',
      signatureText: 'Authorized Signature',
      footerCodeMode: 'qr',
      fieldVisibility: {
        companyLogo: true,
        companyName: true,
        address: true,
        phone: true,
        email: true,
        website: true,
        registration: true,
        billNumber: true,
        billDate: true,
        billStatus: true,
        paymentStatus: true,
        customerName: true,
        customerId: true,
        sku: true,
        productName: true,
        quantity: true,
        unitPrice: true,
        itemDiscount: true,
        lineTotal: true,
        subtotal: true,
        billDiscount: true,
        grandTotal: true,
        notes: true,
        footerTerms: true,
        signature: true,
      },
    },
    bill_refund: {
      headerTitle: 'BILL REFUND NOTE',
      headerSubtitle: '',
      footerText: 'Official sales refund record.',
      termsAndConditions: '',
      signatureText: 'Cashier / Authorized Signature',
      footerCodeMode: 'qr',
      fieldVisibility: {
        companyLogo: true,
        companyName: true,
        address: true,
        phone: true,
        email: false,
        website: false,
        registration: true,
        refundNumber: true,
        billNumber: true,
        refundMode: true,
        refundDate: true,
        refundStatus: true,
        financialStatus: true,
        physicalStatus: true,
        requestedBy: true,
        authorizedBy: true,
        sku: true,
        productName: true,
        soldQty: false,
        refundQty: true,
        unitPrice: true,
        lineRefundAmount: true,
        receivedQty: false,
        acceptedQty: false,
        damagedQty: false,
        refundAmount: true,
        settledAmount: true,
        remainingSettlement: true,
        notes: true,
        signature: true,
      },
    },
    stock_adjustment: {
      headerTitle: 'STOCK ADJUSTMENT NOTE',
      headerSubtitle: '',
      footerText: 'System generated inventory adjustment record.',
      termsAndConditions: '',
      signatureText: 'Verified By / Approved By',
      footerCodeMode: 'off',
      fieldVisibility: {
        companyLogo: true,
        companyName: true,
        address: true,
        phone: true,
        email: false,
        website: false,
        registration: false,
        transactionNumber: true,
        date: true,
        status: true,
        reason: true,
        createdBy: true,
        approvedBy: true,
        sku: true,
        itemName: true,
        itemType: true,
        direction: true,
        systemQty: true,
        countedQty: true,
        diffQty: true,
        unit: true,
        cost: true,
        lineTotal: true,
        totalCost: true,
        signature: true,
      },
    },
    grn: {
      headerTitle: 'GOODS RECEIVED NOTE (GRN)',
      headerSubtitle: '',
      footerText: 'Goods received in good condition.',
      termsAndConditions: '',
      signatureText: 'Received By / Approved By',
      footerCodeMode: 'off',
      fieldVisibility: {
        companyLogo: true,
        companyName: true,
        address: true,
        phone: true,
        email: false,
        website: false,
        registration: false,
        transactionNumber: true,
        date: true,
        vendorName: true,
        status: true,
        reason: true,
        createdBy: true,
        approvedBy: true,
        sku: true,
        itemName: true,
        itemType: true,
        quantity: true,
        unit: true,
        cost: true,
        lineTotal: true,
        totalCost: true,
        signature: true,
      },
    },
    vendor_return: {
      headerTitle: 'VENDOR RETURN NOTE',
      headerSubtitle: '',
      footerText: 'Goods returned to supplier.',
      termsAndConditions: '',
      signatureText: 'Returned By / Approved By',
      footerCodeMode: 'off',
      fieldVisibility: {
        companyLogo: true,
        companyName: true,
        address: true,
        phone: true,
        email: false,
        website: false,
        registration: false,
        transactionNumber: true,
        date: true,
        vendorName: true,
        status: true,
        reason: true,
        createdBy: true,
        approvedBy: true,
        sku: true,
        itemName: true,
        itemType: true,
        quantity: true,
        unit: true,
        cost: true,
        lineTotal: true,
        totalCost: true,
        signature: true,
      },
    },
    wastage: {
      headerTitle: 'WASTAGE ENTRY NOTE',
      headerSubtitle: '',
      footerText: 'System recorded inventory wastage.',
      termsAndConditions: '',
      signatureText: 'Recorded By / Approved By',
      footerCodeMode: 'off',
      fieldVisibility: {
        companyLogo: true,
        companyName: true,
        address: true,
        phone: true,
        email: false,
        website: false,
        registration: false,
        transactionNumber: true,
        date: true,
        status: true,
        reason: true,
        createdBy: true,
        approvedBy: true,
        sku: true,
        itemName: true,
        itemType: true,
        quantity: true,
        unit: true,
        cost: true,
        lineTotal: true,
        totalCost: true,
        signature: true,
      },
    },
  },
};

class PrintSettingsError extends Error {
  constructor(message, status = 400, code = 'PRINT_SETTINGS_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const cleanStr = (val, maxLen = 500) => {
  if (val === undefined || val === null) return '';
  return String(val).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, maxLen);
};

const clampNumber = (val, min, max, fallback) => {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num * 100) / 100));
};

const isSafeImageUrl = (raw) => {
  if (!raw) return true;
  const trimmed = String(raw).trim();
  if (!trimmed) return true;
  if (/^https?:\/\//i.test(trimmed)) return trimmed.length <= 2048;
  return false;
};

const isSafeRasterDataUri = (raw) => {
  if (!raw) return true;
  const trimmed = String(raw).trim();
  if (!trimmed) return true;
  if (trimmed.length > MAX_LOGO_DATA_URI_LENGTH) {
    throw new PrintSettingsError('Embedded logo data URI exceeds 512 KB limit', 400, 'LOGO_TOO_LARGE');
  }
  // Explicitly disallow SVG+XML or arbitrary MIME types to prevent script/XSS payloads
  if (!/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    throw new PrintSettingsError(
      'Logo data URI must be a base64 PNG, JPEG, WEBP, or GIF image',
      400,
      'INVALID_LOGO_FORMAT',
    );
  }
  return true;
};

const isHexColor = (val, fallback) => {
  const str = cleanStr(val, 20);
  return /^#[0-9a-fA-F]{3,8}$/.test(str) ? str : fallback;
};

const mergeBoolMap = (defaults, incoming) => {
  const out = {};
  const src = incoming && typeof incoming === 'object' ? incoming : {};
  for (const key of Object.keys(defaults)) {
    out[key] = src[key] !== undefined ? Boolean(src[key]) : Boolean(defaults[key]);
  }
  return out;
};

export function validateAndNormalizeCompanyInfo(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PrintSettingsError('Invalid company information payload', 400, 'INVALID_COMPANY_INFO');
  }

  const addr = input.address || input.companyAddress || {};
  const contact = input.contact || input.contactDetails || {};
  const reg = input.registration || input.registrationDetails || {};
  const logoIn = input.logo || {};

  const sourceType = logoIn.sourceType === 'data_uri' ? 'data_uri' : 'url';
  const url = cleanStr(logoIn.url ?? input.logoUrl ?? '', 2048);
  const dataUri = cleanStr(logoIn.dataUri ?? '', MAX_LOGO_DATA_URI_LENGTH + 10);

  if (url && !isSafeImageUrl(url)) {
    throw new PrintSettingsError('Logo URL must start with http:// or https://', 400, 'INVALID_LOGO_URL');
  }
  if (dataUri) {
    isSafeRasterDataUri(dataUri);
  }

  return {
    companyName: cleanStr(input.companyName ?? DEFAULT_COMPANY_INFO.companyName, 200) || DEFAULT_COMPANY_INFO.companyName,
    address: {
      line1: cleanStr(addr.line1, 200),
      line2: cleanStr(addr.line2, 200),
      city: cleanStr(addr.city, 100),
      state: cleanStr(addr.state, 100),
      pincode: cleanStr(addr.pincode, 32),
      country: cleanStr(addr.country, 100),
    },
    contact: {
      phone: cleanStr(contact.phone, 60),
      email: cleanStr(contact.email, 160),
      website: cleanStr(contact.website, 200),
    },
    registration: {
      gstin: cleanStr(reg.gstin, 64),
      pan: cleanStr(reg.pan, 64),
      cin: cleanStr(reg.cin, 64),
    },
    logo: {
      showLogo: Boolean(logoIn.showLogo ?? input.showLogo),
      sourceType,
      url,
      dataUri,
    },
  };
}

function normalizeDocumentConfig(defaults, incoming = {}) {
  const src = incoming && typeof incoming === 'object' ? incoming : {};
  const footerCodeMode = ALLOWED_FOOTER_CODE_MODES.includes(src.footerCodeMode)
    ? src.footerCodeMode
    : defaults.footerCodeMode;
  return {
    headerTitle: cleanStr(src.headerTitle ?? defaults.headerTitle, 120) || defaults.headerTitle,
    headerSubtitle: cleanStr(src.headerSubtitle ?? defaults.headerSubtitle, 200),
    footerText: cleanStr(src.footerText ?? defaults.footerText, 300),
    termsAndConditions: cleanStr(src.termsAndConditions ?? defaults.termsAndConditions, 1000),
    signatureText: cleanStr(src.signatureText ?? defaults.signatureText, 120),
    footerCodeMode,
    fieldVisibility: mergeBoolMap(defaults.fieldVisibility, src.fieldVisibility),
  };
}

export function validateAndNormalizePrintSettings(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PrintSettingsError('Invalid print settings payload', 400, 'INVALID_PRINT_SETTINGS');
  }

  const normalizePageAndAppearance = (pageSrc, appSrc, fallbackPage, fallbackApp) => {
    const pIn = pageSrc || {};
    const mIn = pIn.marginsMm || {};
    const aIn = appSrc || {};
    return {
      page: {
        paperSize: ALLOWED_PAPER_SIZES.includes(pIn.paperSize) ? pIn.paperSize : fallbackPage.paperSize,
        orientation: ALLOWED_ORIENTATIONS.includes(pIn.orientation) ? pIn.orientation : fallbackPage.orientation,
        marginsMm: {
          top: clampNumber(mIn.top, 0, 50, fallbackPage.marginsMm.top),
          right: clampNumber(mIn.right, 0, 50, fallbackPage.marginsMm.right),
          bottom: clampNumber(mIn.bottom, 0, 50, fallbackPage.marginsMm.bottom),
          left: clampNumber(mIn.left, 0, 50, fallbackPage.marginsMm.left),
        },
      },
      appearance: {
        fontFamily: ALLOWED_FONT_FAMILIES.includes(aIn.fontFamily) ? aIn.fontFamily : fallbackApp.fontFamily,
        fontSizePx: clampNumber(aIn.fontSizePx, 9, 20, fallbackApp.fontSizePx),
        lineHeight: clampNumber(aIn.lineHeight, 1.1, 2.2, fallbackApp.lineHeight),
        alignment: ALLOWED_ALIGNMENTS.includes(aIn.alignment) ? aIn.alignment : fallbackApp.alignment,
        headerColor: isHexColor(aIn.headerColor, fallbackApp.headerColor),
        accentColor: isHexColor(aIn.accentColor, fallbackApp.accentColor),
        showToolbarHeader: aIn.showToolbarHeader !== undefined
          ? Boolean(aIn.showToolbarHeader)
          : fallbackApp.showToolbarHeader,
      },
    };
  };

  const base = normalizePageAndAppearance(
    input.page,
    input.appearance,
    DEFAULT_PRINT_SETTINGS.page,
    DEFAULT_PRINT_SETTINGS.appearance,
  );
  const profilesIn = input.profiles || {};
  const docsIn = input.documents || {};

  return {
    version: 1,
    page: base.page,
    appearance: base.appearance,
    profiles: {
      sale: normalizePageAndAppearance(profilesIn.sale?.page, profilesIn.sale?.appearance, base.page, base.appearance),
      cost: normalizePageAndAppearance(profilesIn.cost?.page, profilesIn.cost?.appearance, base.page, base.appearance),
    },
    documents: {
      bill: normalizeDocumentConfig(DEFAULT_PRINT_SETTINGS.documents.bill, docsIn.bill),
      bill_refund: normalizeDocumentConfig(DEFAULT_PRINT_SETTINGS.documents.bill_refund, docsIn.bill_refund),
      grn: normalizeDocumentConfig(DEFAULT_PRINT_SETTINGS.documents.grn, docsIn.grn),
      vendor_return: normalizeDocumentConfig(DEFAULT_PRINT_SETTINGS.documents.vendor_return, docsIn.vendor_return),
      wastage: normalizeDocumentConfig(DEFAULT_PRINT_SETTINGS.documents.wastage, docsIn.wastage),
      stock_adjustment: normalizeDocumentConfig(
        DEFAULT_PRINT_SETTINGS.documents.stock_adjustment,
        docsIn.stock_adjustment,
      ),
    },
  };
}

const isEmptyObj = (v) => !v || (typeof v === 'object' && Object.keys(v).length === 0);

const PrintSettingsService = {
  async getConfig() {
    const map = await PrintSettingsRepo.getMany([COMPANY_INFO_KEY, PRINT_SETTINGS_KEY]);
    const rawCompany = map[COMPANY_INFO_KEY]?.value;
    const rawPrint = map[PRINT_SETTINGS_KEY]?.value;
    const companyInfo = isEmptyObj(rawCompany)
      ? structuredClone(DEFAULT_COMPANY_INFO)
      : validateAndNormalizeCompanyInfo(rawCompany);
    const printSettings = isEmptyObj(rawPrint)
      ? structuredClone(DEFAULT_PRINT_SETTINGS)
      : validateAndNormalizePrintSettings(rawPrint);

    return {
      companyInfo,
      printSettings,
      isCompanyConfigured: !isEmptyObj(rawCompany),
      isPrintConfigured: !isEmptyObj(rawPrint),
      updatedAt: {
        companyInfo: map[COMPANY_INFO_KEY]?.updated_at || null,
        printSettings: map[PRINT_SETTINGS_KEY]?.updated_at || null,
      },
    };
  },

  async saveCompanyInfo(payload, userId = null) {
    const normalized = validateAndNormalizeCompanyInfo(payload);
    await PrintSettingsRepo.upsertSetting(COMPANY_INFO_KEY, normalized, userId);
    return this.getConfig();
  },

  async savePrintSettings(payload, userId = null) {
    const normalized = validateAndNormalizePrintSettings(payload);
    await PrintSettingsRepo.upsertSetting(PRINT_SETTINGS_KEY, normalized, userId);
    return this.getConfig();
  },

  async resetConfig(scope = 'all', userId = null) {
    if (scope === 'company' || scope === 'all') {
      await PrintSettingsRepo.upsertSetting(COMPANY_INFO_KEY, structuredClone(DEFAULT_COMPANY_INFO), userId);
    }
    if (scope === 'print' || scope === 'all') {
      await PrintSettingsRepo.upsertSetting(PRINT_SETTINGS_KEY, structuredClone(DEFAULT_PRINT_SETTINGS), userId);
    }
    return this.getConfig();
  },
};

export default PrintSettingsService;
