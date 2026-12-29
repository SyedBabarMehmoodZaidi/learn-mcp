export type SeedPolicyDocument = {
  documentId: string;
  title: string;
  sourceFilename: string;
  content: string;
};

export type CompanyPolicySeed = {
  companyKey: "company-a" | "company-b";
  label: string;
  documents: SeedPolicyDocument[];
};

export type CategorySeed = {
  categoryId: string;
  name: string;
  taxRate: number;
};

export type ProductDescriptionSeed = {
  productId: string;
  categoryId: string;
  categoryName: string;
  sku: string;
  name: string;
  catalogPrice: number;
  description: string;
};

/**
 * Sample sales policies for two companies.
 * Intentionally gives Company A a lower discount limit (10%) than Company B (25%)
 * so cross-company retrieval tests prove each company sees only its own rules.
 */
export const COMPANY_POLICIES: CompanyPolicySeed[] = [
  {
    companyKey: "company-a",
    label: "Northstar Distributors (Company A — 10% max discount)",
    documents: [
      {
        documentId: "discounts",
        title: "Discount Policy",
        sourceFilename: "company-a-discounts.md",
        content: [
          "# Discount Policy — Company A",
          "1. Standard sales reps may offer up to a 10% discount on any single order without manager approval.",
          "2. Any discount above 10% requires written approval from the Sales Director before issuing a quote.",
          "3. Bulk pallet orders of 50 units or more qualify for a fixed 8% volume rebate on top of list price.",
          "4. Clearance and discontinued SKUs are capped at a 15% markdown and cannot be stacked with other promotions.",
        ].join("\n"),
      },
      {
        documentId: "returns",
        title: "Returns & Refunds Policy",
        sourceFilename: "company-a-returns.md",
        content: [
          "# Returns & Refunds Policy — Company A",
          "1. Unopened items in original packaging may be returned within 30 days of delivery for a full refund.",
          "2. Opened items incur a 15% restocking fee and must be returned within 14 days in resalable condition.",
          "3. Damaged or defective items discovered on arrival receive a full replacement or refund if reported within 48 hours.",
          "4. Cold-chain and temperature-sensitive medical storage products cannot be returned once opened due to safety regulations.",
        ].join("\n"),
      },
      {
        documentId: "credit",
        title: "Credit & Payment Terms",
        sourceFilename: "company-a-credit.md",
        content: [
          "# Credit & Payment Terms — Company A",
          "1. Approved business accounts receive Net 30 invoice payment terms starting from the invoice issue date.",
          "2. Overdue balances past 30 days incur a 1.5% monthly late fee until paid in full.",
          "3. New customers must pay by card or bank transfer for their first two purchase orders before applying for credit.",
          "4. All orders over $15,000 require a signed purchase order and finance review prior to dispatch.",
        ].join("\n"),
      },
    ],
  },
  {
    companyKey: "company-b",
    label: "Harbor Supply Co (Company B — 25% max discount)",
    documents: [
      {
        documentId: "discounts",
        title: "Discount Policy",
        sourceFilename: "company-b-discounts.md",
        content: [
          "# Discount Policy — Company B",
          "1. Standard sales reps may offer up to a 25% discount on qualifying orders without manager approval.",
          "2. Discounts exceeding 25% require executive VP Finance sign-off prior to sending the customer quote.",
          "3. Enterprise bulk orders of 100 units or more receive an automatic 20% wholesale tier discount.",
          "4. New customer onboarding orders may receive a 15% introductory promotional discount during the first 60 days.",
        ].join("\n"),
      },
      {
        documentId: "returns",
        title: "Returns & Refunds Policy",
        sourceFilename: "company-b-returns.md",
        content: [
          "# Returns & Refunds Policy — Company B",
          "1. Unopened products may be returned within 45 days of delivery for a full refund with an RMA number.",
          "2. Opened items may be returned within 21 days with a 10% restocking fee if all accessories are included.",
          "3. Defective hardware covered under the 12-month warranty is eligible for free express replacement.",
          "4. Custom-configured thermal cold-storage units are final sale unless damaged in freight transit.",
        ].join("\n"),
      },
      {
        documentId: "credit",
        title: "Credit & Payment Terms",
        sourceFilename: "company-b-credit.md",
        content: [
          "# Credit & Payment Terms — Company B",
          "1. Verified corporate buyers qualify for Net 45 invoice payment terms upon credit check approval.",
          "2. Invoices unpaid beyond Net 45 accrue a 2.0% monthly late payment fee on the overdue balance.",
          "3. Credit limits up to $50,000 are reviewed every 12 months based on on-time payment history.",
          "4. Expedited overnight freight charges are billed separately and are due immediately upon invoice receipt.",
        ].join("\n"),
      },
    ],
  },
];

export const SAMPLE_CATEGORIES: CategorySeed[] = [
  { categoryId: "cat-hardware", name: "Hardware", taxRate: 0.17 },
  { categoryId: "cat-accessories", name: "Accessories", taxRate: 0.12 },
  { categoryId: "cat-networking", name: "Networking", taxRate: 0.15 },
  { categoryId: "cat-furniture", name: "Furniture", taxRate: 0.1 },
];

export const SAMPLE_PRODUCT_DESCRIPTIONS: ProductDescriptionSeed[] = [
  {
    productId: "prod-chair",
    categoryId: "cat-furniture",
    categoryName: "Furniture",
    sku: "SKU-CHAIR",
    name: "Ergonomic Desk Chair",
    catalogPrice: 310,
    description:
      "Ergonomic office desk chair with lumbar support, breathable mesh backrest, and adjustable armrests for all-day comfort.",
  },
  {
    productId: "prod-dock",
    categoryId: "cat-hardware",
    categoryName: "Hardware",
    sku: "SKU-DOCK",
    name: "USB-C Pro Dock",
    catalogPrice: 130,
    description:
      "Multi-port USB-C docking station with dual external display output, Gigabit Ethernet, USB ports, and laptop power delivery.",
  },
  {
    productId: "prod-keyboard",
    categoryId: "cat-accessories",
    categoryName: "Accessories",
    sku: "SKU-KEYBOARD",
    name: "Mechanical Keyboard",
    catalogPrice: 120,
    description:
      "Full-size mechanical keyboard with tactile switches, durable keycaps, and wired USB connectivity for high-volume typing.",
  },
  {
    productId: "prod-monitor",
    categoryId: "cat-hardware",
    categoryName: "Hardware",
    sku: "SKU-MONITOR",
    name: "27-inch 4K Monitor",
    catalogPrice: 380,
    description:
      "27-inch 4K UHD IPS display monitor delivering sharp text, wide viewing angles, and color accuracy for desk workstations.",
  },
  {
    productId: "prod-mouse",
    categoryId: "cat-accessories",
    categoryName: "Accessories",
    sku: "SKU-MOUSE",
    name: "Wireless Mouse",
    catalogPrice: 40,
    description:
      "Compact wireless optical mouse with contoured grip, silent clicks, and long battery life for everyday office and travel use.",
  },
  {
    productId: "prod-router",
    categoryId: "cat-networking",
    categoryName: "Networking",
    sku: "SKU-ROUTER",
    name: "Wi-Fi 6E Router",
    catalogPrice: 220,
    description:
      "Tri-band Wi-Fi 6E wireless router providing high-speed, low-latency coverage for modern offices and multi-device workspaces.",
  },
  {
    productId: "prod-switch",
    categoryId: "cat-networking",
    categoryName: "Networking",
    sku: "SKU-SWITCH",
    name: "8-Port Gigabit Switch",
    catalogPrice: 85,
    description:
      "Unmanaged 8-port Gigabit Ethernet network switch in a sturdy metal enclosure for reliable wired LAN expansion.",
  },
  {
    productId: "prod-webcam",
    categoryId: "cat-accessories",
    categoryName: "Accessories",
    sku: "SKU-WEBCAM",
    name: "HD Webcam",
    catalogPrice: 60,
    description:
      "1080p HD USB webcam with autofocus, built-in dual microphones, and automatic light correction for clear video conferencing.",
  },
];
