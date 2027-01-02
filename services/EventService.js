/**
 * @file EventService.js
 * @description Event business logic handling creation, modifications, category distinct lists, and searches.
 */

import EventRepository from '../repositories/EventRepository.js';
import Category from '../models/Category.js';
import Organization from '../models/Organization.js';
import { fetchLiveWpDirectoryEvents, normalizeTitle, invalidateDirectoryEventsCache } from '../utils/directoryEventsHelper.js';
import { canonicalizeCategoryName, canonicalizeCountryName } from '../utils/wpTaxonomies.js';

function getId(value) {
  if (!value) return null;
  const id = value._id || value.id || value;
  return id?.toString?.() || null;
}

function validateOrganizerPhoneFormat(rawPhone, label = 'Organizer phone number') {
  const trimmedPhone = String(rawPhone || '').trim();
  if (!trimmedPhone) return;
  if (!/^\+\d{1,4}/.test(trimmedPhone)) {
    const err = new Error(`${label} must include a country code starting with + (e.g. +91)`);
    err.statusCode = 400;
    throw err;
  }
  const match = trimmedPhone.match(/^(\+\d{1,4})\s*(.*)$/);
  if (match && match[1] === '+91') {
    const indianNumberDigits = match[2].replace(/\D/g, '');
    if (!/^[789]/.test(indianNumberDigits)) {
      const err = new Error(`${label} (India +91) must start with 9, 8, or 7`);
      err.statusCode = 400;
      throw err;
    }
    if (indianNumberDigits.length !== 10) {
      const err = new Error(`${label} (India +91) must be exactly 10 digits`);
      err.statusCode = 400;
      throw err;
    }
  }
  const digitsOnly = trimmedPhone.replace(/\D/g, '');
  if (digitsOnly.length < 7) {
    const err = new Error(`${label} must contain at least 7 digits`);
    err.statusCode = 400;
    throw err;
  }
  if (digitsOnly.length > 15) {
    const err = new Error(`${label} cannot exceed 15 digits`);
    err.statusCode = 400;
    throw err;
  }
}

function sanitizeAndValidateAlternateContacts(rawEmails, rawPhones, primaryEmail = '', primaryPhone = '') {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const primaryEmailLower = String(primaryEmail || '').trim().toLowerCase();
  const primaryPhoneDigits = String(primaryPhone || '').replace(/\D/g, '');

  let cleanedEmails = undefined;
  if (rawEmails !== undefined) {
    const list = Array.isArray(rawEmails)
      ? rawEmails
      : typeof rawEmails === 'string'
        ? rawEmails.split(',')
        : [];
    const seen = new Set();
    cleanedEmails = [];
    for (const item of list) {
      const clean = String(item || '').trim();
      if (!clean) continue;
      if (!emailRegex.test(clean)) {
        const err = new Error(`Please enter a valid alternate organizer email (${clean})`);
        err.statusCode = 400;
        throw err;
      }
      const lower = clean.toLowerCase();
      if (lower === primaryEmailLower || seen.has(lower)) continue;
      seen.add(lower);
      cleanedEmails.push(clean);
    }
  }

  let cleanedPhones = undefined;
  if (rawPhones !== undefined) {
    const list = Array.isArray(rawPhones)
      ? rawPhones
      : typeof rawPhones === 'string'
        ? rawPhones.split(',')
        : [];
    const seenDigits = new Set();
    cleanedPhones = [];
    for (const item of list) {
      const clean = String(item || '').trim();
      if (!clean || /^\+\d{1,4}$/.test(clean)) continue;
      validateOrganizerPhoneFormat(clean, 'Alternate organizer phone number');
      const digits = clean.replace(/\D/g, '');
      if ((primaryPhoneDigits && digits === primaryPhoneDigits) || seenDigits.has(digits)) continue;
      seenDigits.add(digits);
      cleanedPhones.push(clean);
    }
  }

  return { cleanedEmails, cleanedPhones };
}

class EventService {
  async createEvent(eventData, organizerId, creatorId = null) {
    const trimmedTitle = eventData.title?.trim();
    if (!trimmedTitle || trimmedTitle.length < 3) {
      const err = new Error('Event title is required and must be at least 3 characters');
      err.statusCode = 400;
      throw err;
    }

    if (!eventData.venue || !eventData.venue.trim()) {
      const err = new Error('Event venue is required');
      err.statusCode = 400;
      throw err;
    }

    if (!eventData.city || !eventData.city.trim()) {
      const err = new Error('Event city is required');
      err.statusCode = 400;
      throw err;
    }

    if (/\d/.test(eventData.city)) {
      const err = new Error('City name cannot contain numbers');
      err.statusCode = 400;
      throw err;
    }

    if (!eventData.country || !eventData.country.trim()) {
      const err = new Error('Event country is required');
      err.statusCode = 400;
      throw err;
    }

    if (/\d/.test(eventData.country)) {
      const err = new Error('Country name cannot contain numbers');
      err.statusCode = 400;
      throw err;
    }

    if (!eventData.startDate || isNaN(new Date(eventData.startDate).getTime())) {
      const err = new Error('Valid event start date is required');
      err.statusCode = 400;
      throw err;
    }

    if (!eventData.endDate || isNaN(new Date(eventData.endDate).getTime())) {
      const err = new Error('Valid event end date is required');
      err.statusCode = 400;
      throw err;
    }

    if (new Date(eventData.endDate) < new Date(eventData.startDate)) {
      const err = new Error('Event end date cannot be earlier than start date');
      err.statusCode = 400;
      throw err;
    }

    const parsedLat = eventData.lat !== undefined && eventData.lat !== null && eventData.lat !== '' ? Number(eventData.lat) : null;
    const parsedLng = eventData.lng !== undefined && eventData.lng !== null && eventData.lng !== '' ? Number(eventData.lng) : null;
    if (parsedLat !== null && (Number.isNaN(parsedLat) || parsedLat < -90 || parsedLat > 90)) {
      const err = new Error('Latitude must be a valid number between -90 and 90');
      err.statusCode = 400;
      throw err;
    }
    if (parsedLng !== null && (Number.isNaN(parsedLng) || parsedLng < -180 || parsedLng > 180)) {
      const err = new Error('Longitude must be a valid number between -180 and 180');
      err.statusCode = 400;
      throw err;
    }

    if (!eventData.description || eventData.description.trim().length < 20) {
      const err = new Error('Event description is required and must be at least 20 characters');
      err.statusCode = 400;
      throw err;
    }

    if (eventData.orgEmail) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(eventData.orgEmail.trim())) {
        const err = new Error('Please enter a valid organizer contact email');
        err.statusCode = 400;
        throw err;
      }
    }

    if (eventData.orgPhone) {
      validateOrganizerPhoneFormat(eventData.orgPhone, 'Organizer phone number');
    }

    const { cleanedEmails: createAltEmails, cleanedPhones: createAltPhones } =
      sanitizeAndValidateAlternateContacts(
        eventData.orgAlternateEmails,
        eventData.orgAlternatePhones,
        eventData.orgEmail,
        eventData.orgPhone
      );

    // Strict duplicate check: An event with the same title cannot be created
    const escapedTitle = trimmedTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const existingTitleEvent = await EventRepository.findOne({
      title: { $regex: new RegExp(`^${escapedTitle}$`, 'i') }
    });

    if (existingTitleEvent) {
      const err = new Error(`An event titled "${existingTitleEvent.title}" already exists. Duplicate events cannot be created.`);
      err.statusCode = 409;
      err.existingEvent = {
        _id: existingTitleEvent._id,
        title: existingTitleEvent.title,
        slug: existingTitleEvent.slug,
        city: existingTitleEvent.city,
        venue: existingTitleEvent.venue,
        startDate: existingTitleEvent.startDate,
        endDate: existingTitleEvent.endDate,
        status: existingTitleEvent.status,
        banner: existingTitleEvent.banner,
        orgName: existingTitleEvent.orgName || existingTitleEvent.organizer?.name
      };
      throw err;
    }

    // Also check live WordPress directory events (e.g. Impressions Expo and others)
    try {
      const wpDocs = await fetchLiveWpDirectoryEvents();
      if (Array.isArray(wpDocs)) {
        const norm = (s) => (s || '').toLowerCase().trim().replace(/[^a-z0-9]/g, '');
        const queryNorm = norm(trimmedTitle);
        const wpExact = wpDocs.find(d => norm(d.title) === queryNorm || d.slug === trimmedTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
        if (wpExact) {
          const err = new Error(`An event titled "${wpExact.title}" already exists in VisitExpo. Duplicate events cannot be created.`);
          err.statusCode = 409;
          err.existingEvent = {
            _id: String(wpExact.id || wpExact._id),
            title: wpExact.title,
            slug: wpExact.slug,
            city: wpExact.city,
            venue: wpExact.venue,
            startDate: wpExact.startDate,
            endDate: wpExact.endDate,
            status: 'published',
            isClaimed: false
          };
          throw err;
        }
      }
    } catch (e) {
      if (e.statusCode === 409) throw e;
    }

    // Generate unique slug checking BOTH MongoDB and live WordPress directory slugs
    const baseSlug = this._slugify(eventData.slug || trimmedTitle);
    let slug = baseSlug;
    let wpDocsSnapshot = [];
    try {
      const liveDocs = await fetchLiveWpDirectoryEvents();
      if (Array.isArray(liveDocs)) wpDocsSnapshot = liveDocs;
    } catch (_) {}

    const wpSlugSet = new Set(
      wpDocsSnapshot
        .map(d => (d.slug || '').toLowerCase().trim())
        .filter(Boolean)
    );

    let existing = await EventRepository.findOne({ slug });
    let counter = 1;
    while (existing || wpSlugSet.has(slug.toLowerCase())) {
      slug = `${baseSlug}-${counter}`;
      existing = await EventRepository.findOne({ slug });
      counter++;
    }

    const normalizedCategories = Array.isArray(eventData.categories)
      ? eventData.categories.map(canonicalizeCategoryName).filter(Boolean)
      : (eventData.category ? [canonicalizeCategoryName(eventData.category)].filter(Boolean) : []);
    const normalizedIndustry = canonicalizeCategoryName(
      eventData.industry || normalizedCategories[0] || eventData.category || ''
    );
    const normalizedCountry = canonicalizeCountryName(eventData.country);

    const payload = {
      ...eventData,
      title: trimmedTitle,
      slug,
      country: normalizedCountry,
      industry: normalizedIndustry,
      categories: normalizedCategories,
      lat: parsedLat,
      lng: parsedLng,
      orgAlternateEmails: createAltEmails || [],
      orgAlternatePhones: createAltPhones || [],
      organizer: organizerId
    };
    delete payload.createdBy;
    if (creatorId) payload.createdBy = creatorId;

    // Auto-register category if not existing
    const rawCat = (eventData.category || '').trim();
    if (rawCat) {
      try {
        const catSlug = rawCat.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        await Category.findOneAndUpdate(
          { $or: [{ name: { $regex: new RegExp(`^${rawCat}$`, 'i') } }, { slug: catSlug }] },
          {
            $setOnInsert: {
              name: rawCat,
              slug: catSlug,
              isCustom: true,
              description: `Expos and conventions focused on ${rawCat}.`,
              scope: `Events and exhibitions specializing in ${rawCat}.`,
              subSectors: eventData.industry ? [eventData.industry] : ['General ' + rawCat],
              icon: 'Tag',
              color: '#f59e0b'
            }
          },
          { upsert: true, new: true }
        );
      } catch (catErr) {
        // Ignore duplicate index errors
      }
    }

    const created = await EventRepository.create(payload);
    invalidateDirectoryEventsCache();
    return created;
  }

  async updateEvent(eventId, eventData, actor = {}) {
    // Verify event ownership
    const event = await EventRepository.findById(eventId);
    if (!event) {
      const err = new Error('Event not found');
      err.statusCode = 404;
      throw err;
    }

    const userId = getId(actor.userId);
    const organizationId = getId(actor.organizationId);
    const eventOrganizerId = getId(event.organizer);
    const isAdminActor = ['super_admin', 'sub_admin', 'subadmin', 'admin'].includes(String(actor.role || '').toLowerCase());
    const directOwner =
      (userId && getId(event.createdBy) === userId) ||
      (userId && getId(event.claimedBy) === userId) ||
      (userId && eventOrganizerId === userId) ||
      (organizationId && eventOrganizerId === organizationId);
    const isOrganizationMember =
      userId &&
      eventOrganizerId &&
      await Organization.exists({
        _id: eventOrganizerId,
        'teamMembers.user': userId
      });

    if (!isAdminActor && !directOwner && !isOrganizationMember) {
      const err = new Error('Unauthorized to modify this event');
      err.statusCode = 403;
      throw err;
    }

    const updates = { ...eventData };
    delete updates.organizer;
    delete updates.createdBy;
    delete updates.claimedBy;
    delete updates.claimedAt;
    delete updates.isClaimed;
    delete updates.claimRequests;

    // Duplicate title check if title is changing
    if (updates.title && updates.title.trim().toLowerCase() !== event.title.toLowerCase()) {
      const trimmedTitle = updates.title.trim();
      const escapedTitle = trimmedTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const duplicateEvent = await EventRepository.findOne({
        _id: { $ne: eventId },
        title: { $regex: new RegExp(`^${escapedTitle}$`, 'i') }
      });
      if (duplicateEvent) {
        const err = new Error(`An event titled "${duplicateEvent.title}" already exists. Duplicate events cannot be created.`);
        err.statusCode = 409;
        err.existingEvent = {
          _id: duplicateEvent._id,
          title: duplicateEvent.title,
          slug: duplicateEvent.slug,
          city: duplicateEvent.city,
          venue: duplicateEvent.venue
        };
        throw err;
      }
    }

    const effectiveStart = updates.startDate !== undefined ? new Date(updates.startDate) : new Date(event.startDate);
    const effectiveEnd = updates.endDate !== undefined ? new Date(updates.endDate) : new Date(event.endDate);
    if (Number.isNaN(effectiveStart.getTime()) || Number.isNaN(effectiveEnd.getTime())) {
      const err = new Error('Valid startDate and endDate are required');
      err.statusCode = 400;
      throw err;
    }
    if (effectiveEnd < effectiveStart) {
      const err = new Error('Event end date cannot be earlier than start date');
      err.statusCode = 400;
      throw err;
    }

    if (updates.lat !== undefined) {
      updates.lat = updates.lat !== null && updates.lat !== '' ? Number(updates.lat) : null;
      if (updates.lat !== null && (Number.isNaN(updates.lat) || updates.lat < -90 || updates.lat > 90)) {
        const err = new Error('Latitude must be a valid number between -90 and 90');
        err.statusCode = 400;
        throw err;
      }
    }
    if (updates.lng !== undefined) {
      updates.lng = updates.lng !== null && updates.lng !== '' ? Number(updates.lng) : null;
      if (updates.lng !== null && (Number.isNaN(updates.lng) || updates.lng < -180 || updates.lng > 180)) {
        const err = new Error('Longitude must be a valid number between -180 and 180');
        err.statusCode = 400;
        throw err;
      }
    }
    if (updates.country !== undefined) {
      updates.country = canonicalizeCountryName(updates.country);
    }
    if (Array.isArray(updates.categories)) {
      updates.categories = updates.categories.map(canonicalizeCategoryName).filter(Boolean);
    }
    if (updates.industry !== undefined) {
      updates.industry = canonicalizeCategoryName(updates.industry);
    }

    if (updates.orgEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(updates.orgEmail).trim())) {
      const err = new Error('Please enter a valid organizer contact email');
      err.statusCode = 400;
      throw err;
    }
    if (updates.orgPhone && !/^\+\d{1,4}$/.test(String(updates.orgPhone).trim())) {
      validateOrganizerPhoneFormat(updates.orgPhone, 'Organizer phone number');
    }
    if (updates.orgAlternateEmails !== undefined || updates.orgAlternatePhones !== undefined) {
      const { cleanedEmails: updAltEmails, cleanedPhones: updAltPhones } =
        sanitizeAndValidateAlternateContacts(
          updates.orgAlternateEmails,
          updates.orgAlternatePhones,
          updates.orgEmail !== undefined ? updates.orgEmail : event.orgEmail,
          updates.orgPhone !== undefined ? updates.orgPhone : event.orgPhone
        );
      if (updAltEmails !== undefined) updates.orgAlternateEmails = updAltEmails;
      if (updAltPhones !== undefined) updates.orgAlternatePhones = updAltPhones;
    }

    // Validate explicit custom slug against Mongo and WordPress slugs, or auto-disambiguate on title change
    const currentSlug = String(event.slug || '').toLowerCase().trim();
    const selfId = String(event._id || eventId);
    const selfWpId = event.wpPostId ? String(event.wpPostId) : '';

    if (updates.slug) {
      const requestedSlug = this._slugify(updates.slug);
      // If keeping the event's own existing slug, no conflict check is needed
      if (requestedSlug.toLowerCase() !== currentSlug) {
        const conflictMongo = await EventRepository.findOne({ slug: requestedSlug, _id: { $ne: event._id } });
        let conflictWp = false;
        try {
          const wpDocs = await fetchLiveWpDirectoryEvents();
          if (Array.isArray(wpDocs)) {
            conflictWp = wpDocs.some((d) => {
              const dSlug = String(d.slug || '').toLowerCase().trim();
              if (dSlug !== requestedSlug.toLowerCase()) return false;
              // Never conflict with the event being edited (by Mongo _id, id, wpPostId, or previous slug)
              if (String(d._id || '') === selfId || String(d.id || '') === selfId) return false;
              if (selfWpId && (String(d.id || '') === selfWpId || String(d.wpPostId || '') === selfWpId)) return false;
              if (currentSlug && dSlug === currentSlug) return false;
              return true;
            });
          }
        } catch (_) {}
        if (conflictMongo || conflictWp) {
          const err = new Error(`Slug "${requestedSlug}" is already in use`);
          err.statusCode = 409;
          throw err;
        }
      }
      updates.slug = requestedSlug;
    } else if (updates.title && updates.title !== event.title) {
      const baseSlug = this._slugify(updates.title);
      let slug = baseSlug;
      if (slug.toLowerCase() !== currentSlug) {
        let existing = await EventRepository.findOne({ slug, _id: { $ne: event._id } });
        let counter = 1;
        while (existing) {
          slug = `${baseSlug}-${counter}`;
          existing = await EventRepository.findOne({ slug, _id: { $ne: event._id } });
          counter++;
        }
      }
      updates.slug = slug;
    }

    const updated = await EventRepository.update(eventId, updates);
    invalidateDirectoryEventsCache();
    return updated;
  }

  async deleteEvent(eventId, organizerId) {
    const event = await EventRepository.findById(eventId);
    if (!event) {
      const err = new Error('Event not found');
      err.statusCode = 404;
      throw err;
    }

    if (event.organizer.toString() !== organizerId.toString()) {
      const err = new Error('Unauthorized to delete this event');
      err.statusCode = 403;
      throw err;
    }

    const isClaimedEvent = Boolean(
      event.isClaimed ||
      event.claimedBy ||
      event.claimedAt ||
      (Array.isArray(event.claimRequests) && event.claimRequests.some((r) => r?.status === 'approved'))
    );
    if (isClaimedEvent) {
      const err = new Error('Claimed events cannot be deleted by organizers.');
      err.statusCode = 403;
      throw err;
    }

    await EventRepository.delete(eventId);
    invalidateDirectoryEventsCache();
    return true;
  }

  async getEventBySlug(slug) {
    const event = await EventRepository.findBySlug(slug);
    if (!event) {
      const err = new Error('Event not found');
      err.statusCode = 404;
      throw err;
    }
    return event;
  }

  async queryEvents(filters = {}, options = {}) {
    return await EventRepository.searchAndPaginate(filters, options);
  }

  async getUpcomingEvents(limit) {
    return await EventRepository.findUpcoming(limit);
  }

  async getFeaturedEvents(limit) {
    return await EventRepository.findFeatured(limit);
  }

  async getCategories() {
    return await EventRepository.getCategories();
  }

  async getCities() {
    return await EventRepository.getCities();
  }

  async getCountries() {
    return await EventRepository.getCountries();
  }

  async getLocations() {
    return await EventRepository.getLocations();
  }

  async getOrganizers() {
    return await EventRepository.getOrganizers();
  }

  async getVenues() {
    return await EventRepository.getVenues();
  }

  _slugify(text) {
    return text
      .toString()
      .toLowerCase()
      .trim()
      .replace(/\s+/g, '-')       // Replace spaces with -
      .replace(/[^\w\-]+/g, '')   // Remove all non-word chars
      .replace(/\-\-+/g, '-');    // Replace multiple - with single -
  }
}

export default new EventService();
