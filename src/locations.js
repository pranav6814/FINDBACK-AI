/** Campus zones with rough map coordinates in metres. Edit this table for your campus. */
export const LOCATIONS = Object.freeze({
  library: { label: 'Library', x: 0, y: 0 },
  canteen: { label: 'Canteen', x: 120, y: 40 },
  academic: { label: 'Academic block', x: 60, y: 150 },
  labs: { label: 'Computer labs', x: 140, y: 180 },
  auditorium: { label: 'Auditorium', x: 250, y: 90 },
  sports: { label: 'Sports complex', x: 450, y: 300 },
  hostel: { label: 'Hostel', x: 500, y: 20 },
  gate: { label: 'Main gate / parking', x: 300, y: 400 },
});

export const CATEGORIES = Object.freeze({
  id_card: { label: 'ID or bank card', prompts: ['What name is printed on it?', 'What are the last 4 digits of the number?'] },
  phone: { label: 'Phone', prompts: ['What is the lock-screen picture?', 'Describe the case or any damage.'] },
  electronics: { label: 'Laptop or electronics', prompts: ['What stickers or marks are on it?', 'What is the device name or last 4 of the serial?'] },
  wallet: { label: 'Wallet or purse', prompts: ['What is inside it?', 'What is the brand or lining colour?'] },
  bag: { label: 'Bag or backpack', prompts: ['Name something inside it.', 'Describe a keychain, tag or damage.'] },
  book: { label: 'Book or notebook', prompts: ['What name or note is written inside?', 'What is used as a bookmark?'] },
  keys: { label: 'Keys', prompts: ['How many keys are on the ring?', 'Describe the keychain.'] },
  accessory: { label: 'Accessory or other', prompts: ['Describe a hidden mark or engraving.', 'What is the brand?'] },
});
