// The example order on the landing page: choosing a supplier shows what you would keep.
const board = document.getElementById('board');
const usd = (value) => `$${value.toFixed(2)}`;

function show() {
  const { price, days } = board.querySelector('input:checked').dataset;
  document.getElementById('who').textContent = `It arrives in about ${days} days.`;
  document.getElementById('keep').textContent = usd(Number(board.dataset.paid) - Number(price));
}

board.addEventListener('change', show);
board.addEventListener('submit', (event) => event.preventDefault());
show(); // browsers restore an earlier choice when you come back to the page
