// Quy tắc sức chứa tối đa & phân khu kệ kho theo nhóm linh kiện FAST Computer

const AISLE_CAPACITY = {
  A: 40, // CPU & Tản nhiệt (hộp nhỏ - trung bình)
  B: 20, // VGA, Nguồn & Case (hộp trung bình - lớn)
  C: 40, // RAM & Ổ cứng (hộp nhỏ gọn)
  D: 25, // Mainboard, Màn hình & Gear
  SHOWROOM: 15, // Khu trưng bày Showroom
};

const AISLE_ZONE_LABELS = {
  A: 'Dãy A · CPU & Tản nhiệt',
  B: 'Dãy B · VGA, Nguồn & Case',
  C: 'Dãy C · RAM & Ổ cứng',
  D: 'Dãy D · Mainboard, Màn hình & Gear',
  SHOWROOM: 'Khu Trưng bày Showroom',
};

function getSlotAisleCode(slotName) {
  const s = String(slotName || '').trim();
  if (!s) return null;
  if (s.startsWith('Trưng bày')) return 'SHOWROOM';
  const m = s.match(/^Dãy\s+([A-D])\b/i);
  return m ? m[1].toUpperCase() : null;
}

function getSlotCapacity(slotName) {
  const code = getSlotAisleCode(slotName);
  return code ? AISLE_CAPACITY[code] : 30;
}

function getExpectedAisleForCategory(categoryName) {
  const c = String(categoryName || '').toLowerCase();
  if (!c) return null;
  if (c.includes('cpu') || c.includes('vi xử lý') || c.includes('tản nhiệt') || c.includes('cooler')) return 'A';
  if (c.includes('vga') || c.includes('card màn hình') || c.includes('nguồn') || c.includes('psu') || c.includes('case')) return 'B';
  if (c.includes('ram') || c.includes('bộ nhớ') || c.includes('ssd') || c.includes('hdd') || c.includes('ổ cứng')) return 'C';
  if (
    c.includes('mainboard') ||
    c.includes('bo mạch') ||
    c.includes('màn hình') ||
    c.includes('monitor') ||
    c.includes('gear') ||
    c.includes('ngoại vi') ||
    c.includes('phụ kiện') ||
    c.includes('mạng')
  ) {
    return 'D';
  }
  return null;
}

function isSlotMatchingCategory(slotName, categoryName) {
  const slotCode = getSlotAisleCode(slotName);
  if (!slotCode || slotCode === 'SHOWROOM') return true; // Showroom cho phép trưng bày linh hoạt
  const expected = getExpectedAisleForCategory(categoryName);
  if (!expected) return true;
  return slotCode === expected;
}

function getZoneRecommendationText(categoryName) {
  const expected = getExpectedAisleForCategory(categoryName);
  return expected ? AISLE_ZONE_LABELS[expected] : null;
}

module.exports = {
  AISLE_CAPACITY,
  AISLE_ZONE_LABELS,
  getSlotAisleCode,
  getSlotCapacity,
  getExpectedAisleForCategory,
  isSlotMatchingCategory,
  getZoneRecommendationText,
};
