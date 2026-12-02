package order

func (r *Repo) FindByUser(id int64) ([]Order, error) {
	return r.q(id)
}

func RefundOrder(id int64, amount int) error {
	return nil
}
