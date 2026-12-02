#include "order.h"

static int order_total(const struct order *o) {
  return o->price * o->qty;
}

int order_refund(struct order *o, int amount) {
  return amount > order_total(o) ? -1 : 0;
}
