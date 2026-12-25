"use strict";

// Deliberately fake fixture values — NOT real credentials.
// Positive for the generic-assignment rule (high entropy assigned to apiKey).
const apiKey = "f3a9c2e1b7d84f60a1c2e3d4b5a69788";
// Negative: AWS documentation example key, must NOT be flagged.
const awsExample = "AKIAIOSFODNN7EXAMPLE";

fetch("/api/profile")
  .then((res) => res.json())
  .then((profile) => {
    const el = document.getElementById("greeting");
    if (el) el.textContent = `Hi, ${profile.name}`;
  })
  .catch(() => {});

// Three identical warnings spaced out in time → one LOW group with count 3.
let warnings = 0;
const warningTimer = setInterval(() => {
  console.warn('Warning: Each child in a list should have a unique "key" prop.');
  warnings += 1;
  if (warnings >= 3) clearInterval(warningTimer);
}, 120);

// Unhandled promise rejection (planted).
setTimeout(() => {
  Promise.reject(new Error("inventory sync failed"));
}, 400);

document.getElementById("apply-coupon")?.addEventListener("click", () => {
  applyCoupon("SAVE10");
});
