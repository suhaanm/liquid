// 10,000 deterministic fake accounts (no network, no faker dependency).
const FIRST = ['Olivia', 'Liam', 'Emma', 'Noah', 'Ava', 'Elijah', 'Sophia', 'Mateo', 'Isabella', 'Lucas', 'Mia', 'Levi', 'Amelia', 'Ezra', 'Harper', 'Kai', 'Aisha', 'Ravi', 'Yuki', 'Chen', 'Fatima', 'Diego', 'Ingrid', 'Kofi', 'Zara', 'Mohammed', 'Priya', 'Hiro', 'Nia', 'Omar'];
const LAST = ['Smith', 'Johnson', 'Garcia', 'Brown', 'Kim', 'Patel', 'Nguyen', 'Müller', 'Rossi', 'Silva', 'Okafor', 'Tanaka', 'Haddad', 'Novak', 'Kowalski', 'Andersen', 'Dubois', 'Costa', 'Ibrahim', 'Singh', 'Lopez', 'Wang', 'Ahmed', 'Jensen', 'Moreau'];
const COMPANIES = ['Acme', 'Globex', 'Initech', 'Umbrella', 'Hooli', 'Vandelay', 'Soylent', 'Wonka', 'Stark', 'Wayne', 'Cyberdyne', 'Tyrell', 'Oscorp', 'Massive Dynamic', 'Aperture', 'Pied Piper', 'Dunder Mifflin', 'Monarch', 'Gringotts', 'Northwind'];
const ROLES = ['Owner', 'Admin', 'Developer', 'Analyst', 'Designer', 'Support', 'Finance', 'Viewer'];
const COUNTRIES = ['United States', 'Germany', 'India', 'Brazil', 'Japan', 'Nigeria', 'France', 'Canada', 'Australia', 'Mexico', 'Sweden', 'Kenya', 'Spain', 'South Korea', 'Egypt'];
export const STATUSES = ['active', 'trialing', 'past_due', 'paused', 'churned'];
const PLANS = [
  { name: 'Starter', mrr: [0, 49] },
  { name: 'Team', mrr: [49, 499] },
  { name: 'Business', mrr: [499, 2999] },
  { name: 'Enterprise', mrr: [2999, 24999] },
];

function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function makeAccounts(count = 10_000) {
  const rnd = mulberry32(5209);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const day = 86_400_000;
  const now = Date.UTC(2026, 11, 8);
  return Array.from({ length: count }, (_, i) => {
    const first = pick(FIRST);
    const last = pick(LAST);
    const company = pick(COMPANIES);
    const plan = PLANS[Math.min(3, Math.floor(rnd() ** 1.8 * 4))];
    const signedUp = now - Math.floor(rnd() * 1500) * day;
    return {
      id: i + 1,
      name: `${first} ${last}`,
      email: `${first}.${last}${i + 1}@${company.toLowerCase().replace(/\s+/g, '')}.example`.toLowerCase(),
      company,
      role: pick(ROLES),
      country: pick(COUNTRIES),
      status: STATUSES[Math.floor(rnd() ** 1.6 * STATUSES.length)],
      plan: plan.name,
      mrr: Math.round(plan.mrr[0] + rnd() * (plan.mrr[1] - plan.mrr[0])),
      seats: 1 + Math.floor(rnd() ** 2 * 400),
      signedUp,
      lastSeen: Math.min(now, signedUp + Math.floor(rnd() * (now - signedUp))),
    };
  });
}
