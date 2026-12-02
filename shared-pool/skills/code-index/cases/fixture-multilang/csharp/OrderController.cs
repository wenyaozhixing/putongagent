namespace X {
  public class OrderController : Controller {
    [HttpGet("api/orders")]
    public IActionResult ListOrders(int page) { return Ok(repo.Page(page)); }

    private bool CheckStock(int sku) { return sku > 0; }
  }
}
