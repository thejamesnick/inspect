"use strict";

function renderTotal(value) {
  const el = document.getElementById("total");
  if (el) el.textContent = `$${value}`;
}

function applyCoupon(code) {
  fetch("/api/cart/apply-coupon", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  })
    .then((res) => res.json())
    .then((data) => {
      setTimeout(() => {
        const newTotal = data.cart.total;
        renderTotal(newTotal);
      }, 150);
    });
}
