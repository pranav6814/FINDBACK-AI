import { tokenise } from '../text.js';

/**
 * Intake agent: turns a raw report into searchable attributes.
 * @param {{title: string, description: string, image?: {mime: string, data: string} | null}} report
 * @param {((image: {mime: string, data: string}) => Promise<string[]>) | null} [vision]
 */
export async function analyseItem({ title, description, image }, vision = null) {
  let seen = [];
  let usedVision = false;
  if (image && vision) {
    try {
      seen = await vision(image);
      usedVision = true;
    } catch (error) {
      // A model outage must not block someone from reporting an item.
      console.warn(`Vision analysis skipped: ${error.message}`);
    }
  }
  return { tokens: tokenise([title, description, ...seen].join(' ')), usedVision };
}
