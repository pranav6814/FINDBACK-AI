import { createHash, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { analyseItem } from './agents/intake.js';
import { findMatches, pairCacheKey, selectTopCandidatesForVisual } from './agents/matching.js';
import { checkAnswers, sealChallenges } from './agents/verification.js';
import { createPhotoStore } from './photoStore.js';
import { answerTokens, tokenise } from './text.js';
import { HttpError } from './errors.js';
import { CATEGORIES, LOCATIONS } from './locations.js';
import { parseReport, text } from './validate.js';

const MAX_CLAIM_FAILURES = 3;
const MAX_USER_CLAIM_FAILURES = 5;
const MAX_CODE_FAILURES = 5;
const MAX_ITEMS = 5000;

const sha256 = (value) => createHash('sha256').update(value).digest();
export const sameSecret = (a, b) => timingSafeEqual(sha256(a), sha256(b));
const newCode = () => String(randomInt(0, 1_000_000)).padStart(6, '0');
const bucketKey = (type, category) => `${type}:${category}`;

/**
 * Coordinator agent: owns each item's life cycle and hands work to the other agents.
 * Item status: open -> claimed -> returned, with "review" when a human must decide.
 */
export function createService({ store, vision = null, photoStore = createPhotoStore(), pairMatcher = null }) {
  const { items, users, pairCache } = store;
  const byBucket = new Map();

  const indexItem = (item) => {
    const key = bucketKey(item.type, item.category);
    if (!byBucket.has(key)) byBucket.set(key, new Set());
    byBucket.get(key).add(item.id);
  };
  for (const item of items.values()) indexItem(item);

  const log = (item, agent, message) => item.trail.push({ at: Date.now(), agent, message });
  const notify = (item, message) => item.notifications.push({ at: Date.now(), message });

  const bucketItems = (type, category) => {
    const ids = byBucket.get(bucketKey(type, category));
    if (!ids) return [];
    const list = [];
    for (const id of ids) {
      const item = items.get(id);
      if (item) list.push(item);
    }
    return list;
  };

  const openFound = (lost) =>
    bucketItems('found', lost.category).filter(
      (i) => i.status === 'open' && i.ownerId !== lost.ownerId && !lost.blocked.includes(i.id),
    );

  const matchesFor = (lost) => (lost.status === 'open' ? findMatches(lost, openFound(lost), 5, pairCache) : []);

  const hasOpenMatchFor = (found) =>
    found.status === 'open' &&
    bucketItems('lost', found.category).some(
      (lost) =>
        lost.status === 'open' &&
        lost.ownerId !== found.ownerId &&
        !lost.blocked.includes(found.id) &&
        findMatches(lost, [found], 5, pairCache).length > 0,
    );

  const prunePairCacheFor = (itemId) => {
    for (const key of pairCache.keys()) {
      if (key.startsWith(`${itemId}:`) || key.includes(`:${itemId}:`)) pairCache.delete(key);
    }
  };

  async function enrichVisualMatches(lost, batchState = { geminiDown: false }) {
    if (!pairMatcher || batchState.geminiDown || !lost.hasPhoto || lost.status !== 'open') return;
    const candidates = selectTopCandidatesForVisual(lost, openFound(lost), 5);
    const lostPhoto = photoStore.read(lost.id, lost.photoMeta);
    if (!lostPhoto) return;

    for (const found of candidates) {
      const key = pairCacheKey(lost, found);
      if (pairCache.has(key)) continue;
      const foundPhoto = photoStore.read(found.id, found.photoMeta);
      if (!foundPhoto) continue;
      try {
        const result = await pairMatcher(lostPhoto, foundPhoto);
        pairCache.set(key, { score: result.score });
      } catch (error) {
        batchState.geminiDown = true;
        console.warn(`Visual pair matching skipped (${error.message}); using fallback matching.`);
        log(lost, 'Matching', 'Visual AI matching unavailable; fell back to colour, text, time and place.');
        break;
      }
    }
  }

  /** Tells an owner about candidates they have not heard of yet. */
  function announce(lost) {
    for (const match of matchesFor(lost)) {
      if (lost.announced.includes(match.itemId)) continue;
      lost.announced.push(match.itemId);
      const via = match.matchSource === 'ai' ? ' using AI photo comparison' : match.matchSource === 'fallback' ? ' using fallback matching' : '';
      notify(lost, `Possible match found (${Math.round(match.score * 100)}% similar${via}). Answer the ownership questions to claim it.`);
      log(lost, 'Matching', `Candidate scored ${match.score} (${match.matchSource}): ${match.reasons.join('; ')}`);
    }
  }

  /** Matches every open lost report of this category against what is now available. */
  async function announceCategory(category) {
    const batchState = { geminiDown: false };
    for (const item of bucketItems('lost', category)) {
      if (item.status !== 'open') continue;
      await enrichVisualMatches(item, batchState);
      announce(item);
    }
  }

  /** Other owners whose report fits a held item, so a guesser cannot shut them out. */
  const otherClaimants = (found) =>
    bucketItems('lost', found.category).filter(
      (i) =>
        i.status === 'open' &&
        i.id !== found.review.lostId &&
        i.ownerId !== found.ownerId &&
        !i.blocked.includes(found.id) &&
        findMatches(i, [found], 5, pairCache).length,
    );

  function owned(id, userId) {
    const item = items.get(id);
    // Same 404 for missing and unowned items so IDs cannot be probed.
    if (!item || !userId || item.ownerId !== userId) {
      throw new HttpError(404, 'Report not found.');
    }
    return item;
  }

  function formatReport(item) {
    const { id, type, title, category, location, occurredAt, status, notifications, trail, hasPhoto } = item;
    const matches = type !== 'lost' ? [] : matchesFor(item).map((match) => {
      // Deliberately sparse: the finder's title, text and photo stay private.
      const found = items.get(match.itemId);
      return {
        ...match,
        area: LOCATIONS[found.location].label,
        category: CATEGORIES[found.category].label,
        foundOn: new Date(found.occurredAt).toISOString().slice(0, 10),
        questions: found.challenges.map((c) => c.question),
      };
    });
    const handoverCode = type === 'lost' && status === 'claimed' ? item.code : undefined;
    const hasMatch = type === 'found' ? hasOpenMatchFor(item) : matches.length > 0;
    return {
      id,
      type,
      title,
      category,
      categoryLabel: CATEGORIES[category].label,
      areaLabel: LOCATIONS[location].label,
      occurredAt,
      status,
      hasPhoto,
      hasMatch,
      notifications,
      trail,
      matches,
      handoverCode,
    };
  }

  function approve(lost, found, agent) {
    Object.assign(lost, { status: 'claimed', partnerId: found.id, code: newCode() });
    Object.assign(found, { status: 'claimed', partnerId: lost.id, review: null, codeFailures: 0 });
    log(lost, agent, 'Ownership confirmed.');
    log(found, agent, 'Ownership confirmed for a claimant.');
    notify(lost, 'Ownership confirmed. Show your handover code to the finder only when you get the item.');
    notify(found, 'The owner is verified. When you hand the item over, enter their 6-digit code.');
  }

  function escalate(found, lostId, answers, reason) {
    found.status = 'review';
    found.review = { lostId, answers, reason };
    log(found, 'Coordinator', `Sent to a human reviewer: ${reason}`);
    notify(found, 'A claim on this item needs review by the lost-and-found desk.');
    for (const other of otherClaimants(found)) {
      notify(other, 'An item that may be yours is held for review. Visit the help desk with proof of ownership.');
    }
  }

  return {
    async createReport(body, userId) {
      if (!userId) throw new HttpError(401, 'Please sign in first.');
      const report = parseReport(body);
      if (items.size >= MAX_ITEMS) throw new HttpError(503, 'The register is full. Please contact the lost-and-found desk.');
      const { image, challenges, ...fields } = report;
      const id = randomUUID();
      const photoMeta = image ? photoStore.save(id, image) : null;
      const { tokens, usedVision } = await analyseItem({ ...fields, image }, vision);
      // Secret answer words (raw and normalised) must not influence matching, or scores would confirm guesses.
      const secret = new Set(challenges.flatMap((c) => [...tokenise(c.answer), ...answerTokens(c.answer)]));
      const item = {
        ...fields,
        id,
        ownerId: userId,
        tokens: tokens.filter((word) => !secret.has(word)),
        hasPhoto: Boolean(photoMeta),
        photoMeta,
        status: 'open',
        createdAt: Date.now(),
        challenges: sealChallenges(challenges),
        notifications: [],
        trail: [],
        announced: [],
        blocked: [],
        failures: 0,
      };
      log(item, 'Intake', `Read ${tokens.length} attributes${usedVision ? ', including AI vision' : photoMeta ? ', stored photo safely' : ''}.`);
      items.set(item.id, item);
      indexItem(item);
      if (item.type === 'lost') {
        await enrichVisualMatches(item);
        announce(item);
      } else {
        await announceCategory(item.category);
      }
      store.save();
      return formatReport(item);
    },

    listByOwner(userId) {
      if (!userId) throw new HttpError(401, 'Please sign in first.');
      return [...items.values()]
        .filter((item) => item.ownerId === userId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(formatReport);
    },

    view(id, userId) {
      return formatReport(owned(id, userId));
    },

    removeReport(id, userId) {
      const item = owned(id, userId);
      if (item.status !== 'open') {
        throw new HttpError(409, 'Only open reports can be withdrawn.');
      }
      items.delete(id);
      byBucket.get(bucketKey(item.type, item.category))?.delete(id);
      photoStore.remove(id, item.photoMeta);
      prunePairCacheFor(id);
      store.save();
      return { removed: true, id };
    },

    claim(id, userId, body) {
      const lost = owned(id, userId);
      if (lost.type !== 'lost') throw new HttpError(400, 'Only a lost report can claim an item.');
      const claimant = users.get(userId);
      if ((claimant?.claimFailures ?? 0) >= MAX_USER_CLAIM_FAILURES) {
        throw new HttpError(429, 'Too many incorrect claim attempts on your account. Please visit the help desk.');
      }
      const target = items.get(body?.foundId);
      if (target && target.ownerId === userId) {
        throw new HttpError(403, 'You cannot claim an item you reported as found.');
      }
      const match = matchesFor(lost).find((m) => m.itemId === body?.foundId);
      if (!match) throw new HttpError(409, 'This item is not available to claim.');
      const found = items.get(match.itemId);
      if (!Array.isArray(body.answers) || body.answers.length !== found.challenges.length) {
        throw new HttpError(400, 'Answer every question.');
      }
      const answers = body.answers.map((answer) => text(answer, 'Answer', 100));

      let result;
      if (checkAnswers(found.challenges, answers)) {
        approve(lost, found, 'Verification');
        result = { outcome: 'verified', handoverCode: lost.code };
      } else {
        // Counted on both the found item AND the user account to stop cross-account/cross-item guessing.
        found.failures += 1;
        if (claimant) claimant.claimFailures = (claimant.claimFailures ?? 0) + 1;
        log(lost, 'Verification', 'Answers did not match.');
        const attemptsLeft = Math.max(0, MAX_CLAIM_FAILURES - found.failures);
        const userAttemptsLeft = claimant ? Math.max(0, MAX_USER_CLAIM_FAILURES - claimant.claimFailures) : attemptsLeft;
        if (!attemptsLeft) escalate(found, lost.id, answers, 'too many wrong answers');
        result = { outcome: attemptsLeft ? 'retry' : 'escalated', attemptsLeft, userAttemptsLeft };
      }
      store.save();
      return result;
    },

    handover(id, userId, body) {
      const found = owned(id, userId);
      if (found.type !== 'found' || found.status !== 'claimed') {
        throw new HttpError(409, 'This item is not waiting for a handover.');
      }
      const lost = items.get(found.partnerId);
      if (!sameSecret(String(body.code), lost.code)) {
        found.codeFailures += 1;
        if (found.codeFailures >= MAX_CODE_FAILURES) escalate(found, lost.id, [], 'too many wrong handover codes');
        store.save();
        throw new HttpError(400, 'That code is not correct.');
      }
      for (const item of [lost, found]) {
        item.status = 'returned';
        log(item, 'Recovery', 'Item returned to its owner.');
        notify(item, 'Handover complete. The item is back with its owner.');
      }
      delete lost.code;
      prunePairCacheFor(found.id);
      store.save();
      return { status: 'returned' };
    },

    reviews() {
      return [...items.values()]
        .filter((item) => item.status === 'review')
        .map((found) => {
          const lost = items.get(found.review.lostId);
          const summary = (entry) => (entry ? { title: entry.title, description: entry.description } : { title: '(withdrawn report)', description: '' });
          return {
            foundId: found.id,
            reason: found.review.reason,
            answers: found.review.answers,
            questions: found.challenges.map((c) => c.question),
            found: summary(found),
            lost: summary(lost),
            others: otherClaimants(found).map((other) => ({ lostId: other.id, ...summary(other) })),
          };
        });
    },

    async decide(foundId, { decision, lostId }) {
      const found = items.get(foundId);
      if (found?.status !== 'review') throw new HttpError(404, 'No open review for that item.');
      const chosen = decision === 'approve' && lostId ? otherClaimants(found).find((i) => i.id === lostId) : null;
      if (decision === 'approve' && lostId && !chosen && lostId !== found.review.lostId) {
        throw new HttpError(400, 'That report does not match this item.');
      }
      const lost = chosen ?? items.get(found.review.lostId);
      if (decision === 'approve') {
        if (!lost) throw new HttpError(409, 'That claimant report was withdrawn.');
        if (lost.status !== 'open' && lost.partnerId !== found.id) {
          throw new HttpError(409, 'That owner has already claimed another item.');
        }
        if (found.partnerId && found.partnerId !== lost.id) {
          const prev = items.get(found.partnerId);
          if (prev && prev.partnerId === found.id) {
            Object.assign(prev, { status: 'open', partnerId: null, code: undefined });
            log(prev, 'Human reviewer', 'Previous claim reassigned during review.');
            notify(prev, 'The lost-and-found desk reassigned this claim after review.');
          }
        }
        approve(lost, found, 'Human reviewer');
      } else if (decision === 'reject') {
        if (lost) {
          lost.blocked.push(found.id);
          if (lost.partnerId === found.id) Object.assign(lost, { status: 'open', partnerId: null, code: undefined });
          notify(lost, 'The lost-and-found desk could not confirm your claim.');
        }
        // One guess left: a rejection must not hand out a fresh set of attempts.
        Object.assign(found, { status: 'open', partnerId: null, review: null, failures: MAX_CLAIM_FAILURES - 1 });
        log(found, 'Human reviewer', 'Claim rejected; item reopened.');
        await announceCategory(found.category);
      } else {
        throw new HttpError(400, 'Decision must be approve or reject.');
      }
      store.save();
      return { status: found.status };
    },
  };
}
