/**
 * @file EventRepository.js
 * @description Event-specific data actions, extending BaseRepository.
 */

import mongoose from 'mongoose';
import { BaseRepository } from './BaseRepository.js';
import Event from '../models/Event.js';

class EventRepository extends BaseRepository {
  constructor() {
    super(Event);
  }

  async findBySlug(slug) {
    const isId = mongoose.isValidObjectId(slug);
    const query = isId
      ? { $or: [{ slug }, { _id: slug }] }
      : { $or: [{ slug }, { wpPostId: String(slug) }] };
    return await this.model
      .findOne(query)
      .populate('organizer', 'name logo website description email phone isChatEnabled chatWelcomeMessage chatStatus')
      .populate('claimedBy', 'name email role isVerified isChatEnabled chatWelcomeMessage chatStatus')
      .populate('sessions');
  }

  async findUpcoming(limit = 5) {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);

    // Always return confirmed dated upcoming events first; TBA events only at the end
    const datedUpcoming = await this.model
      .find({
        status: 'published',
        dateTBA: { $ne: true },
        startDate: { $ne: null },
        $or: [
          { endDate: { $gte: today } },
          { endDate: { $exists: false }, startDate: { $gte: today } },
          { endDate: null, startDate: { $gte: today } }
        ]
      })
      .sort({ startDate: 1 })
      .limit(limit)
      .populate('organizer', 'name logo');

    if (datedUpcoming.length >= limit) {
      return datedUpcoming;
    }

    const remaining = limit - datedUpcoming.length;
    const tbaEvents = await this.model
      .find({
        status: 'published',
        $or: [{ dateTBA: true }, { startDate: null }]
      })
      .sort({ createdAt: -1 })
      .limit(remaining)
      .populate('organizer', 'name logo');

    return [...datedUpcoming, ...tbaEvents];
  }

  async findFeatured(limit = 5) {
    const dated = await this.model
      .find({ status: 'published', dateTBA: { $ne: true }, startDate: { $ne: null } })
      .sort({ createdAt: -1 })
      .limit(limit)
      .populate('organizer', 'name logo');

    if (dated.length >= limit) {
      return dated;
    }

    const remaining = limit - dated.length;
    const tbaEvents = await this.model
      .find({
        status: 'published',
        $or: [{ dateTBA: true }, { startDate: null }]
      })
      .sort({ createdAt: -1 })
      .limit(remaining)
      .populate('organizer', 'name logo');

    return [...dated, ...tbaEvents];
  }

  async getCategories() {
    return await this.model.distinct('categories', { status: 'published' });
  }

  async getCities() {
    return await this.model.distinct('city', { status: 'published' });
  }

  async getCountries() {
    return await this.model.distinct('country', { status: 'published' });
  }

  async getLocations() {
    return await this.model.aggregate([
      { $match: { status: 'published', city: { $exists: true, $nin: [null, ''] } } },
      {
        $group: {
          _id: {
            city: { $toLower: { $trim: { input: { $ifNull: ['$city', ''] } } } },
            state: { $toLower: { $trim: { input: { $ifNull: ['$state', ''] } } } },
            country: { $toLower: { $trim: { input: { $ifNull: ['$country', ''] } } } }
          },
          city: { $first: '$city' },
          state: { $first: '$state' },
          country: { $first: '$country' }
        }
      },
      { $sort: { country: 1, state: 1, city: 1 } }
    ]);
  }

  async getOrganizers() {
    return await this.model.aggregate([
      { $match: { status: 'published', organizer: { $ne: null } } },
      { $group: { _id: '$organizer', count: { $sum: 1 } } },
      {
        $lookup: {
          from: 'organizations',
          localField: '_id',
          foreignField: '_id',
          as: 'organization'
        }
      },
      { $unwind: '$organization' },
      {
        $project: {
          _id: '$organization._id',
          name: '$organization.name',
          logo: '$organization.logo',
          website: '$organization.website',
          count: 1
        }
      },
      { $sort: { count: -1 } }
    ]);
  }

  async getVenues() {
    const now = new Date();
    return await this.model.aggregate([
      { $match: { venue: { $exists: true, $ne: '' } } },
      {
        $group: {
          _id: { $toLower: { $trim: { input: '$venue' } } },
          venueName: { $first: '$venue' },
          city: { $first: '$city' },
          state: { $first: '$state' },
          country: { $first: '$country' },
          totalEvents: { $sum: 1 },
          upcomingEvents: {
            $sum: {
              $cond: [
                {
                  $or: [
                    { $gte: ['$endDate', now] },
                    { $gte: ['$startDate', now] }
                  ]
                },
                1,
                0
              ]
            }
          },
          sampleEventImage: { $first: '$banner' }
        }
      },
      { $sort: { upcomingEvents: -1, totalEvents: -1 } }
    ]);
  }

  async searchAndPaginate(filters = {}, options = {}) {
    const filter = {};

    if (filters.all !== 'true' && filters.all !== true && filters.status !== 'all') {
      if (filters.status) {
        filter.status = filters.status;
      } else {
        filter.status = 'published';
      }
    }

    const andConditions = [];

    if (filters.search && String(filters.search).trim()) {
      const terms = String(filters.search)
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 8);
      for (const term of terms) {
        const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regex = { $regex: escaped, $options: 'i' };
        andConditions.push({
          $or: [
            { title: regex },
            { slug: regex },
            { description: regex },
            { venue: regex },
            { address: regex },
            { city: regex },
            { state: regex },
            { country: regex },
            { orgName: regex },
            { categories: regex }
          ]
        });
      }
    }

    if (filters.category) {
      const categories = Array.isArray(filters.category)
        ? filters.category
        : String(filters.category).split(',').map((value) => value.trim()).filter(Boolean);
      if (categories.length === 1) filter.categories = categories[0];
      else if (categories.length > 1) filter.categories = { $in: categories };
    }

    if (filters.city) {
      const cities = Array.isArray(filters.city)
        ? filters.city
        : String(filters.city).split(',').map((value) => value.trim()).filter(Boolean);
      const cityConditions = cities.map((city) => ({
        city: { $regex: String(city).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' }
      }));
      if (cityConditions.length === 1) Object.assign(filter, cityConditions[0]);
      else if (cityConditions.length > 1) andConditions.push({ $or: cityConditions });
    }

    if (filters.country) {
      const countries = Array.isArray(filters.country)
        ? filters.country
        : String(filters.country).split(',').map((value) => value.trim()).filter(Boolean);
      const countryConditions = countries.map((country) => ({
        country: { $regex: String(country).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' }
      }));
      if (countryConditions.length === 1) Object.assign(filter, countryConditions[0]);
      else if (countryConditions.length > 1) andConditions.push({ $or: countryConditions });
    }

    if (filters.state) {
      const states = Array.isArray(filters.state)
        ? filters.state
        : String(filters.state).split(',').map((value) => value.trim()).filter(Boolean);
      const stateConditions = states.map((state) => ({
        state: { $regex: String(state).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' }
      }));
      if (stateConditions.length === 1) Object.assign(filter, stateConditions[0]);
      else if (stateConditions.length > 1) andConditions.push({ $or: stateConditions });
    }

    if (['physical', 'hybrid', 'virtual'].includes(String(filters.eventType || '').toLowerCase())) {
      filter.eventType = String(filters.eventType).toLowerCase();
    }

    if (filters.freeOnly === 'true' || filters.freeOnly === true) {
      filter.isFreeEvent = { $ne: false };
    }

    if (filters.venue) {
      const venues = Array.isArray(filters.venue)
        ? filters.venue
        : String(filters.venue).split(',').map((value) => value.trim()).filter(Boolean);
      const venueConditions = venues.map((venue) => ({
        venue: { $regex: String(venue).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' }
      }));
      if (venueConditions.length === 1) Object.assign(filter, venueConditions[0]);
      else if (venueConditions.length > 1) andConditions.push({ $or: venueConditions });
    }

    if (filters.dateFrom || filters.dateTo) {
      const dateFrom = filters.dateFrom ? new Date(filters.dateFrom) : null;
      const dateTo = filters.dateTo ? new Date(filters.dateTo) : null;
      if (
        (dateFrom && Number.isNaN(dateFrom.getTime())) ||
        (dateTo && Number.isNaN(dateTo.getTime()))
      ) {
        const error = new Error('Invalid event date range.');
        error.statusCode = 400;
        throw error;
      }

      if (dateTo) filter.startDate = { $lte: dateTo };
      if (dateFrom) {
        andConditions.push({
          $or: [
            { endDate: { $gte: dateFrom } },
            { endDate: { $exists: false }, startDate: { $gte: dateFrom } }
          ]
        });
      }
    }

    if (filters.slugs) {
      const rawSlugs = Array.isArray(filters.slugs)
        ? filters.slugs
        : String(filters.slugs)
            .split(',')
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean);
      if (rawSlugs.length > 0) {
        const objectIds = rawSlugs
          .filter((s) => mongoose.isValidObjectId(s))
          .map((s) => new mongoose.Types.ObjectId(s));
        andConditions.push({
          $or: [
            { slug: { $in: rawSlugs } },
            { wpPostId: { $in: rawSlugs } },
            ...(objectIds.length > 0 ? [{ _id: { $in: objectIds } }] : [])
          ]
        });
      }
    }

    if (filters.organizerId) {
      const rawIds = Array.isArray(filters.organizerId)
        ? filters.organizerId
        : String(filters.organizerId).split(',').map(s => s.trim()).filter(Boolean);
      const ids = rawIds
        .filter(id => mongoose.isValidObjectId(id))
        .map(id => new mongoose.Types.ObjectId(id));
      if (ids.length === 0) {
        const page = parseInt(options.page, 10) || 1;
        const limit = parseInt(options.limit, 10) || 10;
        return { docs: [], total: 0, limit, page, pages: 0 };
      }
      andConditions.push({
        $or: [
          { organizer: { $in: ids } },
          { claimedBy: { $in: ids } }
        ]
      });
      // Organizers should be able to view draft events too
      delete filter.status;
      if (filters.status) {
        filter.status = filters.status;
      }
    }

    if (filters.upcoming === 'true' || filters.upcoming === true) {
      const today = new Date();
      today.setUTCHours(0, 0, 0, 0);
      filter.status = 'published';
      andConditions.push({
        $or: [
          { dateTBA: true },
          { endDate: { $gte: today } },
          { endDate: { $exists: false }, startDate: { $gte: today } }
        ]
      });
    }

    if (andConditions.length > 0) {
      filter.$and = andConditions;
    }

    // For public directory queries, push To Be Announced / undated events to the very end
    if (!filters.organizerId && filters.all !== 'true' && filters.all !== true) {
      const page = parseInt(options.page, 10) || 1;
      const limit = parseInt(options.limit, 10) || 10;
      const skip = (page - 1) * limit;
      const sort = options.sort && typeof options.sort === 'object' ? options.sort : { startDate: 1 };
      const populate = options.populate || '';

      const [docs, total] = await Promise.all([
        this.model.aggregate([
          { $match: filter },
          {
            $addFields: {
              _tbaSortRank: {
                $cond: [
                  {
                    $or: [
                      { $eq: ['$dateTBA', true] },
                      { $eq: ['$startDate', null] },
                      { $not: ['$startDate'] }
                    ]
                  },
                  1,
                  0
                ]
              }
            }
          },
          { $sort: { _tbaSortRank: 1, ...sort } },
          { $skip: skip },
          { $limit: limit },
          { $project: { _tbaSortRank: 0 } }
        ]),
        this.count(filter)
      ]);

      if (populate && docs.length > 0) {
        await this.model.populate(docs, populate);
      }

      return {
        docs,
        total,
        limit,
        page,
        pages: Math.ceil(total / limit)
      };
    }

    return await this.paginate(filter, options);
  }
}

export default new EventRepository();
