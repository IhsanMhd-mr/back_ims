import express from 'express';
import path from 'path';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';
import { authMiddleware, requireMinRole, ROLES } from '../middlewares/auth.middleware.js';

const printTemplateRouter = express.Router();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Hosted-safe storage path inside back_ims/data, with read fallback to frontend-2 bundled defaults
const RUNTIME_TEMPLATES_PATH = path.resolve(__dirname, '../../data/printTemplates.json');
const BUNDLED_TEMPLATES_PATH = path.resolve(__dirname, '../../../frontend-2/src/templates/printTemplates.json');

const ALLOWED_TEMPLATE_TYPES = new Set(['color', 'simple']);

const DEFAULT_PRINT_TEMPLATES = {
  templates: {
    color: {
      id: 'color',
      name: 'Color Invoice',
      description: 'Formatted invoice template',
      type: 'color',
      defaultFields: {},
    },
    simple: {
      id: 'simple',
      name: 'Simple Receipt',
      description: 'Compact thermal/plain receipt template',
      type: 'simple',
      defaultFields: {},
    },
  },
  documentTypes: {
    bill: { name: 'Bill', fieldsList: [] },
    grn: { name: 'GRN - Goods Receipt Note', fieldsList: [] },
    wastage: { name: 'Wastage', fieldsList: [] },
    return: { name: 'Return', fieldsList: [] },
  },
};

async function readTemplatesSafe() {
  for (const candidate of [RUNTIME_TEMPLATES_PATH, BUNDLED_TEMPLATES_PATH]) {
    try {
      const raw = await fs.readFile(candidate, 'utf-8');
      return JSON.parse(raw);
    } catch {
      // Try next candidate
    }
  }
  return structuredClone(DEFAULT_PRINT_TEMPLATES);
}

async function writeTemplatesSafe(payload) {
  await fs.mkdir(path.dirname(RUNTIME_TEMPLATES_PATH), { recursive: true });
  await fs.writeFile(RUNTIME_TEMPLATES_PATH, JSON.stringify(payload, null, 2), 'utf-8');
}

printTemplateRouter.use(authMiddleware);

printTemplateRouter.get('/templates', async (req, res) => {
  try {
    const templates = await readTemplatesSafe();
    return res.json({ success: true, data: templates });
  } catch {
    return res.status(500).json({ success: false, message: 'Failed to read print templates' });
  }
});

printTemplateRouter.post('/templates/save', requireMinRole(ROLES.ADMIN), async (req, res) => {
  try {
    const { templates, documentTypes } = req.body || {};
    if (!templates || typeof templates !== 'object' || !documentTypes || typeof documentTypes !== 'object') {
      return res.status(400).json({ success: false, message: 'Missing valid templates or documentTypes object' });
    }

    const currentData = await readTemplatesSafe();
    const updatedData = {
      ...currentData,
      templates,
      documentTypes,
    };

    await writeTemplatesSafe(updatedData);
    return res.json({ success: true, message: 'Print templates saved successfully', data: updatedData });
  } catch {
    return res.status(500).json({ success: false, message: 'Failed to save print templates' });
  }
});

printTemplateRouter.post('/templates/:templateType/save-fields', requireMinRole(ROLES.ADMIN), async (req, res) => {
  try {
    const templateType = String(req.params.templateType || '').trim().toLowerCase();
    const { fieldVisibility } = req.body || {};

    if (!ALLOWED_TEMPLATE_TYPES.has(templateType)) {
      return res.status(400).json({ success: false, message: 'Invalid template type' });
    }
    if (!fieldVisibility || typeof fieldVisibility !== 'object') {
      return res.status(400).json({ success: false, message: 'Missing valid fieldVisibility object' });
    }

    const templates = await readTemplatesSafe();
    if (!templates.templates || !Object.prototype.hasOwnProperty.call(templates.templates, templateType)) {
      return res.status(404).json({ success: false, message: `Template ${templateType} not found` });
    }

    templates.templates[templateType].defaultFields = fieldVisibility;
    await writeTemplatesSafe(templates);

    return res.json({
      success: true,
      message: 'Template fields saved successfully',
      data: templates.templates[templateType],
    });
  } catch {
    return res.status(500).json({ success: false, message: 'Failed to save template fields' });
  }
});

export default printTemplateRouter;
