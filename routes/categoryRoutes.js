/**
 * @file categoryRoutes.js
 * @description API routes for managing event categories, including custom user categories and admin deletion.
 */

import express from 'express';
import Category from '../models/Category.js';
import Event from '../models/Event.js';
import { WP_CATEGORY_TREE, WP_CATEGORY_SLUG_MAP } from '../utils/wpTaxonomies.js';
import { protect, authorize, requirePermission } from '../middlewares/auth.js';

const router = express.Router();

export const DEFAULT_PRESET_CATEGORIES = [
  {
    name: 'Technology & AI',
    slug: 'technology-ai',
    description: 'Artificial intelligence, enterprise SaaS, cloud infrastructure, IoT, and cybersecurity conventions.',
    subSectors: ['Information Technology', 'Artificial Intelligence & ML', 'Cybersecurity & Cloud Computing', 'Robotics & Automation', 'Fintech & Digital Banking'],
    icon: 'Cpu',
    color: '#3b82f6',
    isCustom: false
  },
  {
    name: 'Industrial Manufacturing',
    slug: 'industrial-manufacturing',
    description: 'Heavy machinery, metallurgy, chemical engineering, and manufacturing process automation.',
    subSectors: ['Machinery & Heavy Equipment', 'Industrial Automation & Control', 'Metal, Steel & Metallurgy', 'Tooling, Moulding & Dies'],
    icon: 'Briefcase',
    color: '#64748b',
    isCustom: false
  },
  {
    name: 'Healthcare & Pharma',
    slug: 'healthcare-pharma',
    description: 'Medical devices, pharmaceuticals, hospital infrastructure, biotech research, and surgical symposiums.',
    subSectors: ['Pharmaceuticals & API', 'Medical Devices & Diagnostics', 'Hospital Equipment & Infrastructure', 'Biotechnology & Life Sciences'],
    icon: 'Activity',
    color: '#ef4444',
    isCustom: false
  },
  {
    name: 'Renewable Energy & ESG',
    slug: 'renewable-energy-esg',
    description: 'Solar power, wind energy, EV battery storage, environmental technology, and waste management.',
    subSectors: ['Solar Energy & Photovoltaics', 'EV & Battery Storage Technology', 'Waste Management & Recycling', 'Water & Wastewater Treatment'],
    icon: 'Sprout',
    color: '#22c55e',
    isCustom: false
  },
  {
    name: 'Agriculture & Food Tech',
    slug: 'agri-food-tech',
    description: 'Precision agriculture, farm mechanization, food processing equipment, grain & dairy tech, and culinary expos.',
    subSectors: ['Agri-Machinery & Implements', 'Agritech & Precision Farming', 'Food Processing & Packaging', 'Cold Chain & Logistics'],
    icon: 'Sprout',
    color: '#10b981',
    isCustom: false
  },
  {
    name: 'Consumer Goods & Retail',
    slug: 'consumer-goods-retail',
    description: 'FMCG, fashion apparel, home decor, gems & jewellery, and consumer product showcases.',
    subSectors: ['FMCG & Personal Care', 'Apparel, Fashion & Lifestyle', 'Home Decor, Furniture & Kitchenware', 'Gems & Jewellery'],
    icon: 'Palette',
    color: '#ec4899',
    isCustom: false
  },
  {
    name: 'Automotive & Transport',
    slug: 'automotive-transport',
    description: 'Electric mobility, auto components, commercial fleets, battery technology, and international motor shows.',
    subSectors: ['Electric Vehicles & Hybrid Systems', 'Auto Components & Spare Parts', 'Commercial Vehicles & Logistics', 'Aviation & Aerospace'],
    icon: 'Car',
    color: '#f97316',
    isCustom: false
  },
  {
    name: 'Real Estate, Building & Construction',
    slug: 'construction-infra',
    description: 'Heavy infrastructure machinery, smart urban planning, cement, concrete, and architectural expos.',
    subSectors: ['Construction Machinery & Building Materials', 'Architecture, Interiors & Design', 'HVAC & Refrigeration', 'Smart Home & Lighting Systems'],
    icon: 'HardHat',
    color: '#eab308',
    isCustom: false
  },
  {
    name: 'Services, Finance & Education',
    slug: 'services-finance-education',
    description: 'BFSI, corporate franchise opportunities, study abroad fairs, and B2B services.',
    subSectors: ['BFSI & Investment Services', 'Franchise & Business Opportunities', 'Higher Education & Study Abroad', 'Supply Chain & Warehousing'],
    icon: 'Compass',
    color: '#06b6d4',
    isCustom: false
  }
];

// Helper to slugify
function slugify(text) {
  return (text || '')
    .toString()
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * @desc Get all categories (defaults + customs)
 * @route GET /api/categories
 */
router.get('/', async (req, res) => {
  try {
    const customCats = await Category.find().lean();
    
    // Also discover any unique categories stored directly on MongoDB events that might not be in Category model
    const distinctEventCats = await Event.distinct('category');
    const distinctEventMultiCats = await Event.distinct('categories');
    const allDiscovered = Array.from(new Set([
      ...(distinctEventCats || []).filter(Boolean),
      ...(distinctEventMultiCats || []).filter(Boolean)
    ]));

    const presetNames = new Set(DEFAULT_PRESET_CATEGORIES.map(c => c.name.toLowerCase()));
    const customNames = new Set(customCats.map(c => c.name.toLowerCase()));

    // Auto-create category records for any discovered event categories
    for (const rawName of allDiscovered) {
      const trimmed = String(rawName).trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (!presetNames.has(lower) && !customNames.has(lower)) {
        try {
          const newDoc = await Category.create({
            name: trimmed,
            slug: slugify(trimmed) || `custom-${Date.now()}`,
            isCustom: true,
            description: `User-defined category for ${trimmed} trade shows and expos.`,
            scope: `Events and exhibitions specializing in ${trimmed}.`,
            subSectors: ['General ' + trimmed]
          });
          customCats.push(newDoc.toObject());
          customNames.add(lower);
        } catch (e) {
          // Ignore unique index collision
        }
      }
    }

    // Merge default and custom (allowing DB overrides for edited default categories)
    const dbByKey = new Map();
    customCats.forEach((c) => {
      if (c.slug) dbByKey.set(String(c.slug).toLowerCase(), c);
      if (c.name) dbByKey.set(String(c.name).toLowerCase(), c);
    });
    const usedDbIds = new Set();

    const mergedDefaults = DEFAULT_PRESET_CATEGORIES.map((def) => {
      const override = dbByKey.get(def.slug.toLowerCase()) || dbByKey.get(def.name.toLowerCase());
      if (override) {
        usedDbIds.add(String(override._id));
        return {
          _id: override._id,
          name: override.name || def.name,
          slug: override.slug || def.slug,
          description: override.description || def.description,
          scope: override.scope || override.description || def.description,
          subSectors: Array.isArray(override.subSectors) && override.subSectors.length ? override.subSectors : def.subSectors,
          topHubs: Array.isArray(override.topHubs) && override.topHubs.length ? override.topHubs : ['New Delhi', 'Mumbai', 'Bengaluru'],
          icon: override.icon || def.icon,
          color: override.color || def.color,
          isCustom: false
        };
      }
      return def;
    });

    const remainingCustoms = customCats
      .filter((c) => !usedDbIds.has(String(c._id)))
      .map((c) => ({
        _id: c._id,
        name: c.name,
        slug: c.slug,
        description: c.description || `Exhibitions and expos in ${c.name}.`,
        scope: c.scope || c.description || `Specialized trade fairs in ${c.name}.`,
        subSectors: c.subSectors || [],
        topHubs: c.topHubs || ['New Delhi', 'Mumbai', 'Bengaluru'],
        icon: c.icon || 'Tag',
        color: c.color || '#f59e0b',
        isCustom: c.isCustom !== false,
        createdAt: c.createdAt
      }));

    // Merge canonical WordPress taxonomy parents & sub-categories (e.g. Wedding, Laundry, etc.)
    const combined = [...mergedDefaults, ...remainingCustoms];
    const seenKeys = new Set();
    combined.forEach((c) => {
      if (c.name) seenKeys.add(String(c.name).trim().toLowerCase());
      if (c.slug) seenKeys.add(String(c.slug).trim().toLowerCase());
    });

    const addWpTaxonomyCat = (rawName, parentName = null, children = []) => {
      const cleanName = String(rawName || '').trim();
      if (!cleanName) return;
      const catSlug = WP_CATEGORY_SLUG_MAP[cleanName] || slugify(cleanName);
      if (seenKeys.has(cleanName.toLowerCase()) || (catSlug && seenKeys.has(catSlug.toLowerCase()))) {
        return;
      }
      seenKeys.add(cleanName.toLowerCase());
      if (catSlug) seenKeys.add(catSlug.toLowerCase());
      combined.push({
        name: cleanName,
        slug: catSlug,
        description: parentName
          ? `Exhibitions and expos specializing in ${cleanName} (${parentName}).`
          : `Exhibitions and expos in ${cleanName}.`,
        scope: parentName
          ? `Events and exhibitions specializing in ${cleanName} under ${parentName}.`
          : `Specialized trade fairs in ${cleanName}.`,
        subSectors: Array.isArray(children) && children.length > 0 ? children : [parentName || `General ${cleanName}`],
        topHubs: ['New Delhi', 'Mumbai', 'Bengaluru'],
        icon: 'Tag',
        color: '#f59e0b',
        isCustom: false
      });
    };

    Object.entries(WP_CATEGORY_TREE || {}).forEach(([parentName, subCats]) => {
      addWpTaxonomyCat(parentName, null, Array.isArray(subCats) ? subCats : []);
      if (Array.isArray(subCats)) {
        subCats.forEach((childName) => addWpTaxonomyCat(childName, parentName, []));
      }
    });

    // Attach accurate live event counts from published MongoDB events
    const publishedEvents = await Event.find(
      { status: { $nin: ['cancelled', 'draft', 'pending', 'rejected'] } },
      'category categories'
    ).lean();

    const countByKey = new Map();
    publishedEvents.forEach((ev) => {
      const evKeys = new Set();
      if (ev.category) {
        const name = String(ev.category).trim().toLowerCase();
        if (name) {
          evKeys.add(name);
          evKeys.add(slugify(name));
        }
      }
      if (Array.isArray(ev.categories)) {
        ev.categories.forEach((catVal) => {
          const name = String(catVal || '').trim().toLowerCase();
          if (name) {
            evKeys.add(name);
            evKeys.add(slugify(name));
          }
        });
      }
      evKeys.forEach((k) => {
        countByKey.set(k, (countByKey.get(k) || 0) + 1);
      });
    });

    const result = combined.map((cat) => {
      const nKey = String(cat.name || '').trim().toLowerCase();
      const sKey = String(cat.slug || '').trim().toLowerCase();
      const liveCount = Math.max(countByKey.get(nKey) || 0, countByKey.get(sKey) || 0);
      return {
        ...cat,
        count: liveCount
      };
    });

    return res.json({
      success: true,
      data: {
        categories: result,
        total: result.length,
        totalEvents: publishedEvents.length
      }
    });
  } catch (err) {
    console.error('[categoryRoutes] GET / error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * @desc Create a new custom category
 * @route POST /api/categories
 */
router.post('/', protect, authorize('super_admin', 'sub_admin', 'admin'), requirePermission('categories.manage'), async (req, res) => {
  try {
    const { name, subSectors, description, scope } = req.body;
    const trimmed = (name || '').trim();
    if (!trimmed) {
      return res.status(400).json({ success: false, error: 'Category name is required.' });
    }

    const slug = slugify(trimmed);
    const existing = await Category.findOne({
      $or: [{ name: { $regex: new RegExp(`^${trimmed}$`, 'i') } }, { slug }]
    });

    if (existing) {
      return res.json({
        success: true,
        message: 'Category already exists',
        data: existing
      });
    }

    const created = await Category.create({
      name: trimmed,
      slug: slug || `cat-${Date.now()}`,
      isCustom: true,
      description: description || `Exhibitions and expos specialized in ${trimmed}.`,
      scope: scope || `Trade shows, manufacturer pavilions, and buyer summits in ${trimmed}.`,
      subSectors: Array.isArray(subSectors) && subSectors.length > 0 ? subSectors : ['General ' + trimmed],
      icon: 'Tag',
      color: '#f59e0b'
    });

    return res.status(201).json({
      success: true,
      message: 'Custom category created successfully',
      data: created
    });
  } catch (err) {
    console.error('[categoryRoutes] POST / error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * @desc Update an existing category (name, scope, description, subSectors, topHubs, color)
 * @route PUT /api/categories/:identifier
 */
router.put('/:identifier', protect, authorize('super_admin', 'sub_admin', 'admin'), requirePermission('categories.manage'), async (req, res) => {
  try {
    const rawIdentifier = decodeURIComponent(String(req.params.identifier || '')).trim();
    if (!rawIdentifier) {
      return res.status(400).json({ success: false, error: 'Category identifier is required.' });
    }

    const { name, description, scope, subSectors, topHubs, color, icon, originalName } = req.body || {};
    const escapedId = rawIdentifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    let category = null;
    if (/^[0-9a-fA-F]{24}$/.test(rawIdentifier)) {
      category = await Category.findById(rawIdentifier);
    }
    if (!category) {
      category = await Category.findOne({
        $or: [
          { slug: rawIdentifier.toLowerCase() },
          { name: { $regex: new RegExp(`^${escapedId}$`, 'i') } }
        ]
      });
    }

    const presetMatch = DEFAULT_PRESET_CATEGORIES.find(
      (c) =>
        c.slug.toLowerCase() === rawIdentifier.toLowerCase() ||
        c.name.toLowerCase() === rawIdentifier.toLowerCase() ||
        (originalName && c.name.toLowerCase() === String(originalName).trim().toLowerCase())
    );

    const previousName = category?.name || presetMatch?.name || String(originalName || rawIdentifier).trim();
    const nextName = (name !== undefined ? String(name) : previousName).trim();
    if (!nextName) {
      return res.status(400).json({ success: false, error: 'Category name cannot be empty.' });
    }

    const nextSlug = slugify(nextName) || category?.slug || presetMatch?.slug || `cat-${Date.now()}`;
    const escapedNextName = nextName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const duplicate = await Category.findOne({
      ...(category ? { _id: { $ne: category._id } } : {}),
      $or: [
        { name: { $regex: new RegExp(`^${escapedNextName}$`, 'i') } },
        { slug: nextSlug }
      ]
    });
    if (duplicate) {
      return res.status(409).json({
        success: false,
        error: `Another category named "${duplicate.name}" already exists.`
      });
    }

    const normalizedSubSectors = Array.isArray(subSectors)
      ? subSectors.map((s) => String(s).trim()).filter(Boolean)
      : typeof subSectors === 'string'
        ? subSectors.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;

    const normalizedTopHubs = Array.isArray(topHubs)
      ? topHubs.map((h) => String(h).trim()).filter(Boolean)
      : typeof topHubs === 'string'
        ? topHubs.split(',').map((h) => h.trim()).filter(Boolean)
        : undefined;

    if (category) {
      category.name = nextName;
      category.slug = presetMatch ? category.slug || presetMatch.slug : nextSlug;
      if (description !== undefined) category.description = String(description).trim();
      if (scope !== undefined) category.scope = String(scope).trim();
      if (normalizedSubSectors !== undefined) category.subSectors = normalizedSubSectors;
      if (normalizedTopHubs !== undefined) category.topHubs = normalizedTopHubs;
      if (color !== undefined && String(color).trim()) category.color = String(color).trim();
      if (icon !== undefined && String(icon).trim()) category.icon = String(icon).trim();
      await category.save();
    } else {
      category = await Category.create({
        name: nextName,
        slug: presetMatch ? presetMatch.slug : nextSlug,
        isCustom: !presetMatch,
        description:
          description !== undefined
            ? String(description).trim()
            : presetMatch?.description || `Exhibitions and expos specialized in ${nextName}.`,
        scope:
          scope !== undefined
            ? String(scope).trim()
            : presetMatch?.description || `Trade shows and exhibitions in ${nextName}.`,
        subSectors:
          normalizedSubSectors !== undefined
            ? normalizedSubSectors
            : presetMatch?.subSectors || ['General ' + nextName],
        topHubs:
          normalizedTopHubs !== undefined
            ? normalizedTopHubs
            : ['New Delhi', 'Mumbai', 'Bengaluru'],
        icon: icon || presetMatch?.icon || 'Tag',
        color: color || presetMatch?.color || '#f59e0b'
      });
    }

    // Cascade category rename across all MongoDB events referencing the previous name
    let updatedEventsCount = 0;
    if (previousName && previousName !== nextName) {
      const escapedPrev = previousName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const prevRegex = new RegExp(`^${escapedPrev}$`, 'i');
      const matchedEvents = await Event.find({
        $or: [{ category: prevRegex }, { categories: prevRegex }]
      }).select('_id category categories');

      const bulkOps = matchedEvents.map((ev) => {
        const nextCats = Array.from(
          new Set(
            (Array.isArray(ev.categories) ? ev.categories : [])
              .map((c) => (prevRegex.test(String(c || '').trim()) ? nextName : c))
              .filter(Boolean)
          )
        );
        if (!nextCats.includes(nextName)) nextCats.unshift(nextName);
        return {
          updateOne: {
            filter: { _id: ev._id },
            update: {
              $set: {
                category: prevRegex.test(String(ev.category || '').trim()) ? nextName : ev.category || nextName,
                categories: nextCats
              }
            }
          }
        };
      });

      if (bulkOps.length > 0) {
        const bulkRes = await Event.bulkWrite(bulkOps, { ordered: false });
        updatedEventsCount = bulkRes.modifiedCount || bulkOps.length;
      }
    }

    return res.status(200).json({
      success: true,
      message: `Category "${nextName}" updated successfully.`,
      updatedEventsCount,
      data: category
    });
  } catch (err) {
    console.error('[categoryRoutes] PUT error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * @desc Delete a custom category (Admin action)
 * @route DELETE /api/categories/:identifier
 */
router.delete('/:identifier', protect, authorize('super_admin', 'sub_admin', 'admin'), requirePermission('categories.manage'), async (req, res) => {
  try {
    const { identifier } = req.params;
    if (!identifier) {
      return res.status(400).json({ success: false, error: 'Category identifier is required.' });
    }

    // Check if category exists by ID, slug, or name
    let category = null;
    if (identifier.match(/^[0-9a-fA-F]{24}$/)) {
      category = await Category.findById(identifier);
    }
    if (!category) {
      category = await Category.findOne({
        $or: [
          { slug: identifier.toLowerCase() },
          { name: { $regex: new RegExp(`^${identifier}$`, 'i') } }
        ]
      });
    }

    const catName = category ? category.name : identifier;

    // Check if it's a default category that shouldn't be deleted
    const isDefault = DEFAULT_PRESET_CATEGORIES.some(
      c => c.name.toLowerCase() === catName.toLowerCase() || c.slug === identifier.toLowerCase()
    );
    if (isDefault) {
      return res.status(400).json({
        success: false,
        error: `Cannot delete standard core category "${catName}". Only custom categories can be deleted.`
      });
    }

    if (category) {
      await Category.findByIdAndDelete(category._id);
    }

    // Reassign any MongoDB events in this deleted custom category to fallback 'Trade & Industry'
    await Event.updateMany(
      {
        $or: [
          { category: catName },
          { categories: catName }
        ]
      },
      {
        $pull: { categories: catName },
        $set: { category: 'Trade & Industry' }
      }
    );
    await Event.updateMany(
      {
        category: 'Trade & Industry',
        categories: { $nin: ['Trade & Industry'] }
      },
      {
        $push: { categories: 'Trade & Industry' }
      }
    );

    return res.json({
      success: true,
      message: `Custom category "${catName}" was deleted and its events were reassigned to Trade & Industry.`
    });
  } catch (err) {
    console.error('[categoryRoutes] DELETE error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

export default router;
