package com.x;

public class OrderService {
  private final OrderRepo repo;

  public OrderResponse createOrder(CreateOrderRequest req) {
    validate(req);
    return repo.save(req);
  }

  private void validate(CreateOrderRequest req) {
    if (req.getAmount() < 0) throw new IllegalArgumentException("amount");
  }
}
