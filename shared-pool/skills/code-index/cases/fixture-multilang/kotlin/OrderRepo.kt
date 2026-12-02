class OrderRepo(private val db: Db) {
  fun findByUser(userId: Long): List<Order> = db.query(userId)

  suspend fun refundOrder(orderId: Long, amount: Long) {
    db.update(orderId, amount)
  }
}
