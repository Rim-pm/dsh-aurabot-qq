// 中国行政区词表与中文地名预处理（零外部依赖）。

export const CN_PROVINCES = [
  { short: '北京', full: '北京市', nmcCode: 'ABJ', aliases: ['beijing', 'peking'] },
  { short: '天津', full: '天津市', nmcCode: 'ATJ', aliases: ['tianjin'] },
  { short: '河北', full: '河北省', nmcCode: 'AHE', aliases: ['hebei'] },
  { short: '山西', full: '山西省', nmcCode: 'ASX', aliases: ['shanxi'] },
  { short: '内蒙古', full: '内蒙古自治区', nmcCode: 'ANM', aliases: ['inner mongolia', 'neimenggu', 'nei mongol'] },
  { short: '辽宁', full: '辽宁省', nmcCode: 'ALN', aliases: ['liaoning'] },
  { short: '吉林', full: '吉林省', nmcCode: 'AJL', aliases: ['jilin'] },
  { short: '黑龙江', full: '黑龙江省', nmcCode: 'AHL', aliases: ['heilongjiang'] },
  { short: '上海', full: '上海市', nmcCode: 'ASH', aliases: ['shanghai'] },
  { short: '江苏', full: '江苏省', nmcCode: 'AJS', aliases: ['jiangsu'] },
  { short: '浙江', full: '浙江省', nmcCode: 'AZJ', aliases: ['zhejiang'] },
  { short: '安徽', full: '安徽省', nmcCode: 'AAH', aliases: ['anhui'] },
  { short: '福建', full: '福建省', nmcCode: 'AFJ', aliases: ['fujian'] },
  { short: '江西', full: '江西省', nmcCode: 'AJX', aliases: ['jiangxi'] },
  { short: '山东', full: '山东省', nmcCode: 'ASD', aliases: ['shandong'] },
  { short: '河南', full: '河南省', nmcCode: 'AHA', aliases: ['henan'] },
  { short: '湖北', full: '湖北省', nmcCode: 'AHB', aliases: ['hubei'] },
  { short: '湖南', full: '湖南省', nmcCode: 'AHN', aliases: ['hunan'] },
  { short: '广东', full: '广东省', nmcCode: 'AGD', aliases: ['guangdong'] },
  { short: '广西', full: '广西壮族自治区', nmcCode: 'AGX', aliases: ['guangxi'] },
  { short: '海南', full: '海南省', nmcCode: 'AHI', aliases: ['hainan'] },
  { short: '重庆', full: '重庆市', nmcCode: 'ACQ', aliases: ['chongqing'] },
  { short: '四川', full: '四川省', nmcCode: 'ASC', aliases: ['sichuan'] },
  { short: '贵州', full: '贵州省', nmcCode: 'AGZ', aliases: ['guizhou'] },
  { short: '云南', full: '云南省', nmcCode: 'AYN', aliases: ['yunnan'] },
  { short: '西藏', full: '西藏自治区', nmcCode: 'AXZ', aliases: ['tibet', 'xizang'] },
  { short: '陕西', full: '陕西省', nmcCode: 'ASN', aliases: ['shaanxi'] },
  { short: '甘肃', full: '甘肃省', nmcCode: 'AGS', aliases: ['gansu'] },
  { short: '青海', full: '青海省', nmcCode: 'AQH', aliases: ['qinghai'] },
  { short: '宁夏', full: '宁夏回族自治区', nmcCode: 'ANX', aliases: ['ningxia'] },
  { short: '新疆', full: '新疆维吾尔自治区', nmcCode: 'AXJ', aliases: ['xinjiang'] },
  { short: '香港', full: '香港特别行政区', nmcCode: 'AXG', aliases: ['hong kong', 'hongkong'] },
  { short: '澳门', full: '澳门特别行政区', nmcCode: 'AAM', aliases: ['macau', 'macao'] },
  { short: '台湾', full: '台湾省', nmcCode: 'ATW', aliases: ['taiwan'] },
]

const PROVINCE_BY_SHORT = new Map(CN_PROVINCES.map((p) => [p.short, p]))

// 按前缀长度降序排列，保证「内蒙古」「黑龙江」等长名称优先匹配
const PROVINCE_PREFIXES = CN_PROVINCES
  .flatMap((p) => [
    { token: p.full, short: p.short },
    { token: p.short, short: p.short },
  ])
  .sort((a, b) => b.token.length - a.token.length)

const CITY_SUFFIX_RE = /(?:特别行政区|自治区|自治州|地区|盟|市|省)$/
const DISTRICT_SUFFIX_RE = /(?:新区|区|县|市)$/

/** 将省名（中文全称/简称或英文别名）归一化为标准简称；非中国省份返回空串。 */
export function normalizeProvince(text) {
  const raw = String(text || '').trim()
  if (!raw) return ''
  const lower = raw.toLowerCase()
  for (const p of CN_PROVINCES) {
    if (raw === p.short || raw === p.full || raw.startsWith(p.short) || lower.includes(p.short.toLowerCase())) {
      return p.short
    }
    for (const alias of p.aliases) {
      if (lower === alias || lower.includes(alias)) return p.short
    }
  }
  return ''
}

/** 根据省名返回中央气象台省码（如 安徽 -> AAH）。 */
export function getNmcProvinceCode(province) {
  const short = normalizeProvince(province)
  return (short && PROVINCE_BY_SHORT.get(short)?.nmcCode) || ''
}

/** 剥离市/省/自治区等行政后缀；剥离后太短（< 2）则保留原名。 */
export function stripCitySuffix(text) {
  const clean = String(text || '').trim()
  if (!clean) return ''
  const stripped = clean.replace(CITY_SUFFIX_RE, '').trim()
  return stripped.length >= 2 ? stripped : clean
}

/** 剥离区/县/新区等基层行政后缀；剥离后太短（< 2）则保留原名。 */
export function stripDistrictSuffix(text) {
  const clean = String(text || '').trim()
  if (!clean) return ''
  const stripped = clean.replace(DISTRICT_SUFFIX_RE, '').trim()
  return stripped.length >= 2 ? stripped : clean
}

/**
 * 解析中文「省+市/区县」组合输入（如「江苏南通」「上海浦东」「辽宁朝阳」）。
 * 若输入本身不含省前缀或剥离后没有剩余地名（如「上海」「合肥市」），保持 hasProvincePrefix=false。
 */
export function parseChinesePlace(input) {
  const raw = String(input || '').trim()
  if (!raw) return { raw: '', province: '', city: '', hasProvincePrefix: false }

  for (const { token, short } of PROVINCE_PREFIXES) {
    if (!raw.startsWith(token)) continue
    let rest = raw.slice(token.length).replace(/^[\s·,，\-/]+/, '').trim()
    if (!rest) continue
    // 防止「上海市」被误拆成 province=上海 + city=市
    if (/^(?:市|省|区|县|自治区|特别行政区)$/.test(rest)) continue
    if (rest.length === 1 && !/[\u4e00-\u9fff]/.test(rest)) continue
    return {
      raw,
      province: short,
      city: rest,
      hasProvincePrefix: true,
    }
  }

  return {
    raw,
    province: '',
    city: raw,
    hasProvincePrefix: false,
  }
}
