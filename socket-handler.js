// @ts-nocheck
import { Server } from 'socket.io';

const SUITS = ['hearts', 'diamonds', 'clubs', 'spades'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const HAND_SIZE = 4;
const KEESH_WINDOW_MS = 10000;

// Optional house rules; each can be toggled independently between rounds.
const DEFAULT_RULES = {
	fortyRule: true, // 4 cards worth 40+ at round end score negative
	sixtyNine: true, // a total of 96 becomes 69 and vice versa
	hundredRule: true, // a total of exactly 100 becomes 50
	joker: true, // one joker (-2, or +13 for the 40 rule) is added to the deck
	tripleJ: true, // a hand of only 3-4 jacks (one may be the joker) scores 10x
	slowPlay: false // every timer is doubled and there's a pause between turns
};
const TURN_GAP_MS = 5000; // slow play: minimum pause after a turn before the next draw

function slowFactor(game) {
	return game.rules?.slowPlay ? 2 : 1;
}

function keeshWindowMs(game) {
	return KEESH_WINDOW_MS * slowFactor(game);
}
const RULE_NAMES = {
	fortyRule: '40 rule',
	sixtyNine: '69 rule',
	hundredRule: '100 rule',
	joker: 'Joker',
	tripleJ: 'TripleJ rule',
	slowPlay: 'Slow play rule'
};

function createDeck() {
	return SUITS.flatMap((suit) => RANKS.map((rank) => ({ suit, rank })));
}

function buildDeck(playerCount, rules = DEFAULT_RULES) {
	const deck = buildStandardDeck(playerCount);
	if (rules.joker) deck.push({ suit: 'joker', rank: 'Joker' });
	return deck;
}

function buildStandardDeck(playerCount) {
	const single = createDeck();
	if (playerCount >= 7) {
		return [...single, ...single];
	} else if (playerCount === 6) {
		const extra = single.filter((c) => c.suit === 'spades' || c.suit === 'diamonds');
		return [...single, ...extra];
	}
	return single;
}

function shuffle(array) {
	const a = [...array];
	for (let i = a.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[a[i], a[j]] = [a[j], a[i]];
	}
	return a;
}

function isRed(card) {
	return card.suit === 'hearts' || card.suit === 'diamonds';
}

function cardPoints(card) {
	if (card.rank === 'Joker') return -2;
	if (card.rank === 'K') return isRed(card) ? 12 : 0;
	if (card.rank === 'Q') return 11;
	if (card.rank === 'J') return -1;
	if (card.rank === 'A') return 1;
	return parseInt(card.rank, 10);
}

function cardLabel(card) {
	return card.rank === 'Joker' ? 'the Joker' : `${card.rank} of ${card.suit}`;
}

function drawnCardAction(card) {
	if (card.rank === '7' || card.rank === '8') return 'peek';
	if (card.rank === '9' || card.rank === '10') return 'spy';
	if (card.rank === 'Q') return 'blindSwap';
	if (card.rank === 'K' && isRed(card)) return 'lookyLookySwap';
	return null;
}

const games = new Map();
const socketRoom = new Map();

function getOrCreateGame(roomId) {
	if (!games.has(roomId)) {
		games.set(roomId, {
			id: roomId,
			status: 'waiting',
			players: [],
			waitingPlayers: [],
			deck: [],
			discardPile: [],
			dealerIndex: 0,
			currentPlayerIndex: 0,
			drawnCard: null,
			drawnAction: null,
			pendingChoice: null,
			keeshCallerId: null,
			keeshRoundAnchorId: null,
			finalScores: null,
			totalScores: {},
			matchWinnerIds: null,
			rules: { ...DEFAULT_RULES },
			ruleProposal: null,
			keeshWindow: null,
			pendingEndGame: null,
			log: [],
			chat: []
		});
	}
	return games.get(roomId);
}

function removeSocketFromGame(socket) {
	const roomId = socketRoom.get(socket.id);
	if (!roomId) return;
	const game = games.get(roomId);
	if (!game) return;
	socketRoom.delete(socket.id);
	socket.leave(roomId);
	const waitingIndex = game.waitingPlayers.findIndex((p) => p.id === socket.id);
	if (waitingIndex !== -1) {
		const [waiting] = game.waitingPlayers.splice(waitingIndex, 1);
		log(game, `${waiting.name} left before joining`);
		if (game.players.length === 0 && game.waitingPlayers.length === 0) {
			games.delete(roomId);
		} else {
			broadcastState(game);
		}
		return;
	}
	if (game.status === 'waiting') {
		game.players = game.players.filter((p) => p.id !== socket.id);
		if (game.players.length === 0) {
			games.delete(roomId);
		} else {
			broadcastState(game);
		}
	} else {
		const player = game.players.find((p) => p.id === socket.id);
		if (player) {
			player.disconnected = true;
			log(game, `${player.name} disconnected (hand preserved)`);
			resolveRuleProposal(game);
			if (game.currentPlayerIndex >= game.players.length) game.currentPlayerIndex = 0;
			broadcastState(game);
		}
	}
}

function log(game, message) {
	game.log.push(message);
	if (game.log.length > 20) game.log.shift();
}

function chatMessage(game, playerId, text) {
	const player = findPlayerOrWaiting(game, playerId);
	if (!player || !text || typeof text !== 'string') return;
	const trimmed = text.trim();
	if (trimmed.length === 0) return;
	if (trimmed.length > 200) return;
	game.chat.push({
		playerId: player.id,
		name: player.name,
		text: trimmed,
		timestamp: Date.now()
	});
	if (game.chat.length > 100) game.chat.shift();
	broadcastState(game);
}

function currentPlayerId(game) {
	if (game.players.length === 0) return null;
	return game.players[game.currentPlayerIndex].id;
}

function findPlayerOrWaiting(game, playerId) {
	return game.players.find((p) => p.id === playerId) || game.waitingPlayers.find((p) => p.id === playerId);
}

function getStateForPlayer(game, playerId) {
	const player = findPlayerOrWaiting(game, playerId);
	if (!player) return null;
	const isCurrent = currentPlayerId(game) === playerId;
	return {
		id: game.id,
		status: game.status,
		myPlayerId: playerId,
		waitingToJoin: game.waitingPlayers.includes(player),
		waitingPlayers: game.waitingPlayers.map((p) => ({ id: p.id, name: p.name })),
		myHand: player.hand,
		myKnownCards: player.knownCards,
		drawnCard: game.drawnCard && isCurrent ? game.drawnCard : null,
		drawnAction: game.drawnCard && isCurrent ? game.drawnAction : null,
		pendingChoice: game.pendingChoice?.playerId === playerId ? game.pendingChoice : null,
		nextTurnInMs: game.nextTurnAt ? Math.max(0, game.nextTurnAt - Date.now()) : 0,
		players: game.players.map((p) => ({
			id: p.id,
			name: p.name,
			handCount: p.hand.filter((c) => c !== null).length,
			handSlots: p.hand.map((c) => c !== null),
			looked: p.looked,
			isCurrent: currentPlayerId(game) === p.id,
			disconnected: p.disconnected ?? false,
			score: game.finalScores?.[p.id] ?? null
		})),
		currentPlayerId: currentPlayerId(game),
		dealerPlayerId: game.players[game.dealerIndex]?.id ?? null,
		keeshCallerId: game.keeshCallerId,
		discardPileTop: game.discardPile.length > 0 ? game.discardPile[game.discardPile.length - 1] : null,
		finalScores: game.finalScores,
		totalScores: game.totalScores,
		matchWinnerIds: game.matchWinnerIds,
		keeshWindow: game.keeshWindow,
		rules: game.rules,
		ruleProposal: game.ruleProposal,
		pendingEndGame: game.pendingEndGame ? { endsAt: game.pendingEndGame.endsAt } : null,
		chat: game.chat,
		revealedHands: game.status === 'finished'
			? game.players.map((p) => ({ id: p.id, name: p.name, hand: p.hand }))
			: null,
		log: game.log
	};
}

function broadcastState(game) {
	for (const player of [...game.players, ...game.waitingPlayers]) {
		player.socket.emit('state', getStateForPlayer(game, player.id));
	}
}

function broadcastSwapHighlight(game, slots) {
	for (const player of game.players) {
		player.socket.emit('swapHighlight', slots);
	}
}

function reconnectPlayer(game, socket, existing, newName) {
	const oldId = existing.id;
	socketRoom.delete(oldId);
	existing.id = socket.id;
	existing.name = newName;
	existing.socket = socket;
	existing.disconnected = false;
	if (game.totalScores[socket.id] === undefined && game.totalScores[oldId] !== undefined) {
		game.totalScores[socket.id] = game.totalScores[oldId];
		delete game.totalScores[oldId];
	}
	socket.join(game.id);
	socketRoom.set(socket.id, game.id);
	broadcastState(game);
}

function addPlayer(game, socket, playerName, playerId) {
	if (game.players.find((p) => p.id === socket.id)) return;
	const name = playerName || `Player ${game.players.length + 1}`;

	if (playerId) {
		const existing = game.players.find((p) => p.playerId === playerId);
		if (existing) {
			reconnectPlayer(game, socket, existing, name);
			return;
		}
	}

	if (game.status !== 'waiting') {
		const existing = game.players.find((p) => p.name === name);
		if (existing) {
			reconnectPlayer(game, socket, existing, name);
			return;
		}
		addWaitingPlayer(game, socket, name, playerId);
		return;
	}

	if (game.players.find((p) => p.name === name)) {
		socket.emit('nameTaken', { name });
		return;
	}

	game.players.push({
		id: socket.id,
		playerId: playerId || null,
		name,
		hand: [],
		knownCards: [],
		looked: false,
		socket
	});
	if (game.totalScores[socket.id] === undefined) {
		game.totalScores[socket.id] = 0;
	}
	socket.join(game.id);
	socketRoom.set(socket.id, game.id);
	broadcastState(game);
}

// A player who joins mid-game waits until the next round is dealt, then is
// seated with the average of the other players' total scores.
function addWaitingPlayer(game, socket, name, playerId) {
	let existing = playerId ? game.waitingPlayers.find((p) => p.playerId === playerId) : null;
	if (!existing) {
		const sameName = game.waitingPlayers.find((p) => p.name === name);
		if (sameName && sameName.playerId && playerId && sameName.playerId !== playerId) {
			socket.emit('nameTaken', { name });
			return;
		}
		existing = sameName;
	}
	if (existing) {
		socketRoom.delete(existing.id);
		existing.id = socket.id;
		existing.name = name;
		existing.socket = socket;
	} else {
		game.waitingPlayers.push({ id: socket.id, playerId: playerId || null, name, socket });
		log(game, `${name} will join at the start of the next round`);
	}
	socket.join(game.id);
	socketRoom.set(socket.id, game.id);
	broadcastState(game);
}

function admitWaitingPlayers(game) {
	if (game.waitingPlayers.length === 0) return;
	const totals = game.players.map((p) => game.totalScores[p.id] || 0);
	const average = totals.length > 0 ? Math.round(totals.reduce((a, b) => a + b, 0) / totals.length) : 0;
	for (const w of game.waitingPlayers) {
		game.players.push({
			id: w.id,
			playerId: w.playerId,
			name: w.name,
			hand: [],
			knownCards: [],
			looked: false,
			socket: w.socket
		});
		game.totalScores[w.id] = average;
		log(game, `${w.name} joined the game with ${average} points`);
	}
	game.waitingPlayers = [];
}

function canChangeRules(game) {
	return game.status === 'waiting' || game.status === 'finished';
}

function proposeRuleChange(game, socket, rule, value) {
	const player = game.players.find((p) => p.id === socket.id);
	if (!player) return;
	if (!canChangeRules(game)) {
		socket.emit('error', 'Rules can only be changed between rounds');
		return;
	}
	if (!(rule in DEFAULT_RULES) || typeof value !== 'boolean') {
		socket.emit('error', 'Unknown rule');
		return;
	}
	if (game.ruleProposal) {
		socket.emit('error', 'Another rule change is already being voted on');
		return;
	}
	if (game.rules[rule] === value) return;
	game.ruleProposal = { rule, value, proposerId: player.id, approvals: [player.id] };
	log(game, `${player.name} proposes turning the ${RULE_NAMES[rule]} ${value ? 'on' : 'off'}`);
	resolveRuleProposal(game);
	broadcastState(game);
}

function voteRuleChange(game, socket, approve) {
	const player = game.players.find((p) => p.id === socket.id);
	const proposal = game.ruleProposal;
	if (!player || !proposal) return;
	if (!approve) {
		game.ruleProposal = null;
		log(game, `${player.name} rejected the ${RULE_NAMES[proposal.rule]} change`);
		broadcastState(game);
		return;
	}
	if (!proposal.approvals.includes(player.id)) proposal.approvals.push(player.id);
	resolveRuleProposal(game);
	broadcastState(game);
}

// Applies the pending rule change once every connected player has agreed.
function resolveRuleProposal(game) {
	const proposal = game.ruleProposal;
	if (!proposal) return;
	const voters = game.players.filter((p) => !p.disconnected);
	if (!voters.every((p) => proposal.approvals.includes(p.id))) return;
	game.rules[proposal.rule] = proposal.value;
	game.ruleProposal = null;
	log(game, `Everyone agreed — the ${RULE_NAMES[proposal.rule]} is now ${proposal.value ? 'on' : 'off'}`);
}

function removePlayer(game, socket, targetPlayerId) {
	const remover = game.players.find((p) => p.id === socket.id);
	if (!remover) return;
	const targetIndex = game.players.findIndex((p) => p.id === targetPlayerId);
	if (targetIndex === -1) {
		socket.emit('error', 'Player not found');
		return;
	}
	const target = game.players[targetIndex];

	if (game.status !== 'waiting') {
		if (targetIndex === game.currentPlayerIndex) {
			game.drawnCard = null;
			game.drawnAction = null;
			game.pendingChoice = null;
			game.keeshWindow = null;
			if (game.pendingEndGame) {
				clearTimeout(game.pendingEndGame.timer);
				game.pendingEndGame = null;
			}
		}
		if (game.keeshCallerId === target.id) {
			game.keeshCallerId = null;
			game.keeshRoundAnchorId = null;
		}
	}

	socketRoom.delete(target.id);
	delete game.totalScores[target.id];
	game.players.splice(targetIndex, 1);

	if (game.players.length === 0) {
		games.delete(game.id);
		return;
	}

	if (targetIndex < game.currentPlayerIndex) {
		game.currentPlayerIndex--;
	}
	if (game.currentPlayerIndex >= game.players.length) {
		game.currentPlayerIndex = 0;
	}
	if (targetIndex < game.dealerIndex) {
		game.dealerIndex--;
	}
	if (game.dealerIndex >= game.players.length) {
		game.dealerIndex = 0;
	}

	log(game, `${remover.name} removed ${target.name} from the game`);
	resolveRuleProposal(game);
	broadcastState(game);
}

function startGame(game, socket) {
	if (game.status !== 'waiting') {
		socket.emit('error', 'Game already started');
		return;
	}
	if (game.players.length < 2) {
		socket.emit('error', 'Need at least 2 players');
		return;
	}
	game.ruleProposal = null;
	game.deck = shuffle(buildDeck(game.players.length, game.rules));
	for (const p of game.players) {
		p.hand = game.deck.splice(0, HAND_SIZE);
		p.knownCards = new Array(HAND_SIZE).fill(false);
		p.looked = false;
		p.gotPenaltyThisRound = false;
	}
	game.discardPile = [];
	game.dealerIndex = 0;
	game.currentPlayerIndex = 1 % game.players.length;
	game.drawnCard = null;
	game.drawnAction = null;
	game.pendingChoice = null;
	game.keeshCallerId = null;
	game.keeshRoundAnchorId = null;
	game.finalScores = null;
	game.status = 'looking';
	log(game, `${game.players[0].name} deals. ${game.players[game.currentPlayerIndex].name} goes first.`);
	broadcastState(game);
}

function lookAtCard(game, socket, cardIndex) {
	const player = game.players.find((p) => p.id === socket.id);
	if (!player) return;
	if (game.status !== 'looking') {
		socket.emit('error', 'Not in look phase');
		return;
	}
	if (player.looked) {
		socket.emit('error', 'You already looked at a card');
		return;
	}
	if (cardIndex < 0 || cardIndex >= player.hand.length || player.hand[cardIndex] === null) {
		socket.emit('error', 'Invalid card');
		return;
	}
	player.knownCards[cardIndex] = false;
	player.looked = true;
	log(game, `${player.name} looked at their card ${cardIndex + 1}`);
	socket.emit('peekReveal', { cardIndex, card: player.hand[cardIndex], duration: 3000 * slowFactor(game) });
	broadcastSwapHighlight(game, [{ playerId: player.id, cardIndex }]);
	if (game.players.every((p) => p.looked)) {
		game.status = 'playing';
		log(game, 'All players ready. First turn begins.');
	}
	broadcastState(game);
}

function currentPlayer(game) {
	return game.players[game.currentPlayerIndex];
}

function nextPlayer(game) {
	if (game.pendingEndGame) return;
	game.drawnCard = null;
	game.drawnAction = null;
	game.pendingChoice = null;
	if (game.keeshCallerId && game.status === 'playing') {
		let steps = 0;
		let nextIndex = game.currentPlayerIndex;
		while (steps <= game.players.length) {
			nextIndex = (nextIndex + 1) % game.players.length;
			steps++;
			if (game.players[nextIndex].id === game.keeshRoundAnchorId) {
				game.currentPlayerIndex = nextIndex;
				game.keeshWindow = null;
				startEndGameDelay(game);
				return;
			}
			if (game.players[nextIndex].hand.some((c) => c !== null)) {
				game.currentPlayerIndex = nextIndex;
				game.keeshWindow = null;
				return;
			}
		}
		// Fallback: all non-caller players are empty
		game.currentPlayerIndex = (game.currentPlayerIndex + 1) % game.players.length;
		return;
	}
	game.currentPlayerIndex = (game.currentPlayerIndex + 1) % game.players.length;
}

function startEndGameDelay(game) {
	const ms = 10000 * slowFactor(game);
	game.pendingEndGame = {
		endsAt: Date.now() + ms,
		timer: setTimeout(() => {
			if (game.pendingEndGame) {
				game.pendingEndGame = null;
				endGame(game);
			}
		}, ms)
	};
	log(game, `Final snap window: ${ms / 1000} seconds to snap`);
	broadcastState(game);
}

function finishTurnWithKeeshWindow(game, playerId) {
	const ms = keeshWindowMs(game);
	game.keeshWindow = { playerId: playerId, expiresAt: Date.now() + ms };
	// Slow play: the next player can't draw until a few seconds after this turn
	// ends, even if the keesh window is passed straight away.
	game.nextTurnAt = game.rules?.slowPlay ? Date.now() + TURN_GAP_MS : null;
	broadcastState(game);
	setTimeout(() => {
		if (game.keeshWindow && game.keeshWindow.playerId === playerId) {
			game.keeshWindow = null;
			nextPlayer(game);
			broadcastState(game);
		}
	}, ms);
}

function ensureDeck(game) {
	if (game.deck.length > 0) return;
	if (game.discardPile.length > 1) {
		const top = game.discardPile.pop();
		game.deck = shuffle(game.discardPile);
		game.discardPile = [top];
	}
}

// Every regular discard (made on a player's turn) bumps discardCount, which is
// what lifts a wrong-snap block.
function discard(game, card) {
	game.discardPile.push(card);
	game.discardCount = (game.discardCount || 0) + 1;
}

function removeCardFromHand(player, cardIndex) {
	player.hand[cardIndex] = null;
	player.knownCards[cardIndex] = false;
}

function addCardToHand(player, card, slotIndex = null) {
	if (slotIndex !== null && player.hand[slotIndex] === null) {
		player.hand[slotIndex] = card;
		player.knownCards[slotIndex] = false;
		return;
	}
	const emptyIndex = player.hand.findIndex((c) => c === null);
	if (emptyIndex !== -1) {
		player.hand[emptyIndex] = card;
		player.knownCards[emptyIndex] = false;
		return;
	}
	player.hand.push(card);
	player.knownCards.push(false);
}

function drawCard(game, socket) {
	const player = game.players.find((p) => p.id === socket.id);
	if (!player) return;
	if (game.status !== 'playing') {
		socket.emit('error', 'Game not in progress');
		return;
	}
	if (currentPlayer(game).id !== player.id) {
		socket.emit('error', 'Not your turn');
		return;
	}
	if (game.drawnCard) {
		socket.emit('error', 'You already drew a card');
		return;
	}
	if (game.pendingEndGame) {
		socket.emit('error', 'Game is ending — no more draws');
		return;
	}
	if (game.keeshWindow) {
		socket.emit('error', 'Wait for the keesh window to close');
		return;
	}
	if (game.nextTurnAt && Date.now() < game.nextTurnAt) {
		socket.emit('error', 'Your turn starts in a moment');
		return;
	}
	ensureDeck(game);
	if (game.deck.length === 0) {
		socket.emit('error', 'No cards left to draw');
		return;
	}
	const card = game.deck.pop();
	game.drawnCard = card;
	game.drawnAction = drawnCardAction(card);
	log(game, `${player.name} drew a card`);
	broadcastState(game);
}

function discardDrawn(game, socket) {
	const player = game.players.find((p) => p.id === socket.id);
	if (!player) return;
	if (game.status !== 'playing') {
		socket.emit('error', 'Game not in progress');
		return;
	}
	if (currentPlayer(game).id !== player.id) {
		socket.emit('error', 'Not your turn');
		return;
	}
	if (!game.drawnCard) {
		socket.emit('error', 'No drawn card to discard');
		return;
	}
	const action = game.drawnAction;
	discard(game, game.drawnCard);
	game.drawnCard = null;
	game.drawnAction = null;
	if (action === 'peek') {
		game.pendingChoice = { playerId: player.id, type: 'peek', cardIndex: null };
		log(game, `${player.name} discarded a peek card — choosing a card to peek`);
		broadcastState(game);
	} else if (action === 'spy') {
		game.pendingChoice = { playerId: player.id, type: 'spy', targetPlayerId: null, targetCardIndex: null };
		log(game, `${player.name} discarded a spy card — choosing a card to spy`);
		broadcastState(game);
	} else if (action === 'blindSwap') {
		game.pendingChoice = { playerId: player.id, type: 'blindSwap', targetPlayerId: null, targetCardIndex: null, ownCardIndex: null };
		log(game, `${player.name} discarded and is choosing a blind swap`);
		broadcastState(game);
	} else if (action === 'lookyLookySwap') {
		game.pendingChoice = { playerId: player.id, type: 'lookyLookySwap', targetPlayerId: null, targetCardIndex: null, ownCardIndex: null };
		log(game, `${player.name} discarded and is choosing a looky-looky swap`);
		broadcastState(game);
	} else {
		log(game, `${player.name} discarded the drawn card`);
		finishTurnWithKeeshWindow(game, player.id);
	}
}

function skipAction(game, socket) {
	const player = game.players.find((p) => p.id === socket.id);
	if (!player) return;
	if (!game.pendingChoice || game.pendingChoice.playerId !== player.id) {
		socket.emit('error', 'No action to skip');
		return;
	}
	if (!['peek', 'spy', 'blindSwap', 'lookyLookySwap'].includes(game.pendingChoice.type)) {
		socket.emit('error', 'Cannot skip this action');
		return;
	}
	log(game, `${player.name} skipped the action`);
	game.pendingChoice = null;
	finishTurnWithKeeshWindow(game, player.id);
}

function swapCard(game, socket, cardIndex) {
	const player = game.players.find((p) => p.id === socket.id);
	if (!player) return;
	if (game.status !== 'playing') {
		socket.emit('error', 'Game not in progress');
		return;
	}
	if (currentPlayer(game).id !== player.id) {
		socket.emit('error', 'Not your turn');
		return;
	}
	if (!game.drawnCard) {
		socket.emit('error', 'No drawn card to swap');
		return;
	}
	if (cardIndex < 0 || cardIndex >= player.hand.length) {
		socket.emit('error', 'Invalid card');
		return;
	}
	const oldCard = player.hand[cardIndex];
	player.hand[cardIndex] = game.drawnCard;
	player.knownCards[cardIndex] = false;
	game.drawnCard = null;
	game.drawnAction = null;
	if (oldCard) discard(game, oldCard);
	log(game, `${player.name} swapped their card ${cardIndex + 1} with the drawn card`);
	broadcastSwapHighlight(game, [{ playerId: player.id, cardIndex }]);
	finishTurnWithKeeshWindow(game, player.id);
}

function peekCard(game, socket, cardIndex) {
	const player = game.players.find((p) => p.id === socket.id);
	if (!player) return;
	if (game.status !== 'playing') {
		socket.emit('error', 'Game not in progress');
		return;
	}
	if (currentPlayer(game).id !== player.id) {
		socket.emit('error', 'Not your turn');
		return;
	}
	const viaChoice = game.pendingChoice?.playerId === player.id && game.pendingChoice?.type === 'peek';
	if (!viaChoice && (!game.drawnCard || game.drawnAction !== 'peek')) {
		socket.emit('error', 'No peek available');
		return;
	}
	if (cardIndex < 0 || cardIndex >= player.hand.length || player.hand[cardIndex] === null) {
		socket.emit('error', 'Invalid card');
		return;
	}
	if (!viaChoice) {
		discard(game, game.drawnCard);
		game.drawnCard = null;
		game.drawnAction = null;
	}
	game.pendingChoice = null;
	player.knownCards[cardIndex] = false;
	log(game, `${player.name} peeked at their card ${cardIndex + 1}`);
	player.socket.emit('peekReveal', { cardIndex, card: player.hand[cardIndex], duration: 3000 * slowFactor(game) });
	broadcastSwapHighlight(game, [{ playerId: player.id, cardIndex }]);
	finishTurnWithKeeshWindow(game, player.id);
}

function spyCard(game, socket, targetPlayerId, cardIndex) {
	const player = game.players.find((p) => p.id === socket.id);
	if (!player) return;
	if (game.status !== 'playing') {
		socket.emit('error', 'Game not in progress');
		return;
	}
	if (currentPlayer(game).id !== player.id) {
		socket.emit('error', 'Not your turn');
		return;
	}
	const viaChoice = game.pendingChoice?.playerId === player.id && game.pendingChoice?.type === 'spy';
	if (!viaChoice && (!game.drawnCard || game.drawnAction !== 'spy')) {
		socket.emit('error', 'No spy available');
		return;
	}
	const target = game.players.find((p) => p.id === targetPlayerId);
	if (!target || cardIndex < 0 || cardIndex >= target.hand.length || target.hand[cardIndex] === null) {
		socket.emit('error', 'Invalid spy target');
		return;
	}
	if (game.keeshCallerId === target.id) {
		socket.emit('error', "Can't spy on the keesh caller's cards");
		return;
	}
	if (!viaChoice) {
		discard(game, game.drawnCard);
		game.drawnCard = null;
		game.drawnAction = null;
	}
	game.pendingChoice = null;
	player.socket.emit('spyResult', {
		playerId: targetPlayerId,
		cardIndex,
		card: target.hand[cardIndex],
		duration: 3000 * slowFactor(game)
	});
	target.socket.emit('spyNotify', { cardIndex, spiedBy: player.name });
	log(game, `${player.name} spied on ${target.name}'s card ${cardIndex + 1}`);
	broadcastSwapHighlight(game, [{ playerId: target.id, cardIndex }]);
	finishTurnWithKeeshWindow(game, player.id);
}

function blindSwap(game, socket) {
	const player = game.players.find((p) => p.id === socket.id);
	if (!player) return;
	if (game.status !== 'playing') {
		socket.emit('error', 'Game not in progress');
		return;
	}
	if (currentPlayer(game).id !== player.id) {
		socket.emit('error', 'Not your turn');
		return;
	}
	if (!game.drawnCard || game.drawnAction !== 'blindSwap') {
		socket.emit('error', 'No blind swap available');
		return;
	}
	discard(game, game.drawnCard);
	game.drawnCard = null;
	game.drawnAction = null;
	game.pendingChoice = {
		playerId: player.id,
		type: 'blindSwap',
		targetPlayerId: null,
		targetCardIndex: null,
		ownCardIndex: null
	};
	log(game, `${player.name} discarded the queen and is choosing a blind swap`);
	broadcastState(game);
}

function lookyLookySwap(game, socket) {
	const player = game.players.find((p) => p.id === socket.id);
	if (!player) return;
	if (game.status !== 'playing') {
		socket.emit('error', 'Game not in progress');
		return;
	}
	if (currentPlayer(game).id !== player.id) {
		socket.emit('error', 'Not your turn');
		return;
	}
	if (!game.drawnCard || game.drawnAction !== 'lookyLookySwap') {
		socket.emit('error', 'No looky-looky swap available');
		return;
	}
	discard(game, game.drawnCard);
	game.drawnCard = null;
	game.drawnAction = null;
	game.pendingChoice = {
		playerId: player.id,
		type: 'lookyLookySwap',
		targetPlayerId: null,
		targetCardIndex: null,
		ownCardIndex: null
	};
	log(game, `${player.name} discarded the red king and is choosing a looky-looky swap`);
	broadcastState(game);
}

function selectSwapOwnCard(game, socket, cardIndex) {
	const player = game.players.find((p) => p.id === socket.id);
	if (!player) return;
	if (
		!game.pendingChoice ||
		game.pendingChoice.playerId !== player.id ||
		(game.pendingChoice.type !== 'blindSwap' && game.pendingChoice.type !== 'lookyLookySwap')
	) {
		socket.emit('error', 'No swap in progress');
		return;
	}
	if (game.pendingChoice.targetPlayerId === null || game.pendingChoice.targetCardIndex === null) {
		socket.emit('error', 'Select an opponent card first');
		return;
	}
	if (game.pendingChoice.ownCardIndex !== null) {
		socket.emit('error', 'You already selected your card');
		return;
	}
	if (cardIndex < 0 || cardIndex >= player.hand.length || player.hand[cardIndex] === null) {
		socket.emit('error', 'Invalid card');
		return;
	}
	const choice = game.pendingChoice;
	const chosenTarget = game.players.find((p) => p.id === choice.targetPlayerId);
	const chosenCard = chosenTarget?.hand[choice.targetCardIndex];
	const cardChanged = choice.type === 'lookyLookySwap' ? chosenCard !== choice.targetCard : !chosenCard;
	if (cardChanged) {
		// Someone snapped the chosen card mid-choice; let the player pick again.
		choice.targetPlayerId = null;
		choice.targetCardIndex = null;
		choice.targetCard = undefined;
		socket.emit('error', 'That card was snapped — choose another opponent card');
		broadcastState(game);
		return;
	}
	if (choice.type === 'blindSwap') {
		const target = game.players.find((p) => p.id === choice.targetPlayerId);
		if (!target) return;
		const ownIndex = cardIndex;
		const targetCardIndex = choice.targetCardIndex;
		const targetCard = target.hand[targetCardIndex];
		const playerCard = player.hand[ownIndex];
		player.hand[ownIndex] = targetCard;
		player.knownCards[ownIndex] = false;
		target.hand[targetCardIndex] = playerCard;
		target.knownCards[targetCardIndex] = false;
		game.pendingChoice = null;
		log(game, `${player.name} blind-swapped their card ${ownIndex + 1} with ${target.name}'s card ${targetCardIndex + 1}`);
		broadcastSwapHighlight(game, [{ playerId: player.id, cardIndex: ownIndex }, { playerId: target.id, cardIndex: targetCardIndex }]);
		if (targetCardIndex !== null) {
			target.socket.emit('swapNotify', { cardIndex: targetCardIndex, swappedBy: player.name });
		}
		finishTurnWithKeeshWindow(game, player.id);
		return;
	}
	const target2 = game.players.find((p) => p.id === choice.targetPlayerId);
	if (!target2) return;
	const ownCard = player.hand[cardIndex];
	const targetCard2 = target2.hand[choice.targetCardIndex];
	player.hand[cardIndex] = targetCard2;
	player.knownCards[cardIndex] = false;
	target2.hand[choice.targetCardIndex] = ownCard;
	target2.knownCards[choice.targetCardIndex] = false;
	log(game, `${player.name} swapped their card ${cardIndex + 1} with ${target2.name}'s card ${choice.targetCardIndex + 1} (looky-looky)`);
	game.pendingChoice = null;
	broadcastSwapHighlight(game, [{ playerId: player.id, cardIndex }, { playerId: target2.id, cardIndex: choice.targetCardIndex }]);
	target2.socket.emit('swapNotify', { cardIndex: choice.targetCardIndex, swappedBy: player.name });
	finishTurnWithKeeshWindow(game, player.id);
	return;
}

function selectSwapOpponentCard(game, socket, targetPlayerId, cardIndex) {
	const player = game.players.find((p) => p.id === socket.id);
	if (!player) return;
	if (
		!game.pendingChoice ||
		game.pendingChoice.playerId !== player.id ||
		(game.pendingChoice.type !== 'blindSwap' && game.pendingChoice.type !== 'lookyLookySwap')
	) {
		socket.emit('error', 'No swap in progress');
		return;
	}
	if (game.pendingChoice.targetPlayerId !== null || game.pendingChoice.targetCardIndex !== null) {
		socket.emit('error', 'You already selected an opponent card');
		return;
	}
	const target = game.players.find((p) => p.id === targetPlayerId);
	if (!target || cardIndex < 0 || cardIndex >= target.hand.length || target.hand[cardIndex] === null) {
		socket.emit('error', 'Invalid swap target');
		return;
	}
	if (game.keeshCallerId === target.id) {
		socket.emit('error', "Can't swap with the keesh caller's cards");
		return;
	}
	const choice = game.pendingChoice;
	choice.targetPlayerId = targetPlayerId;
	choice.targetCardIndex = cardIndex;
	if (choice.type === 'lookyLookySwap') {
		choice.targetCard = target.hand[cardIndex];
		target.socket.emit('spyNotify', { cardIndex, spiedBy: player.name });
		player.socket.emit('spyResult', {
			playerId: target.id,
			cardIndex,
			card: target.hand[cardIndex],
			duration: 3000 * slowFactor(game)
		});
		log(game, `${player.name} peeked at ${target.name}'s card ${cardIndex + 1} and is deciding`);
		broadcastSwapHighlight(game, [{ playerId: target.id, cardIndex }]);
	} else {
		log(game, `${player.name} chose ${target.name}'s card ${cardIndex + 1} to swap with`);
	}
	broadcastState(game);
}

function resolveLookyLookySwap(game, socket, swap) {
	const player = game.players.find((p) => p.id === socket.id);
	if (!player) return;
	if (!game.pendingChoice || game.pendingChoice.playerId !== player.id || game.pendingChoice.type !== 'lookyLookySwap') {
		socket.emit('error', 'No looky-looky swap to resolve');
		return;
	}
	const { ownCardIndex, targetPlayerId, targetCardIndex } = game.pendingChoice;
	if (ownCardIndex === null || targetPlayerId === null || targetCardIndex === null) {
		socket.emit('error', 'Swap not ready');
		return;
	}
	const target = game.players.find((p) => p.id === targetPlayerId);
	if (!target) return;
	if (swap) {
		const playerCard = player.hand[ownCardIndex];
		const targetCard = target.hand[targetCardIndex];
		player.hand[ownCardIndex] = targetCard;
		player.knownCards[ownCardIndex] = false;
		target.hand[targetCardIndex] = playerCard;
		target.knownCards[targetCardIndex] = false;
		log(game, `${player.name} swapped their card ${ownCardIndex + 1} with ${target.name}'s card ${targetCardIndex + 1} (looky-looky)`);
		game.pendingChoice = null;
		broadcastSwapHighlight(game, [{ playerId: player.id, cardIndex: ownCardIndex }, { playerId: target.id, cardIndex: targetCardIndex }]);
		target.socket.emit('swapNotify', { cardIndex: targetCardIndex, swappedBy: player.name });
	} else {
		log(game, `${player.name} declined the looky-looky swap of ${target.name}'s card ${targetCardIndex + 1}`);
		game.pendingChoice = null;
	}
	finishTurnWithKeeshWindow(game, player.id);
}

function checkAutomaticKeesh(game, player) {
	if (!player.hand.every((c) => c === null) || game.keeshCallerId) return;
	if (currentPlayer(game).id !== player.id) {
		// Player emptied their hand out of turn (e.g. via a snap). Keesh triggers
		// automatically, but play continues as normal starting with whoever is
		// already up next; the empty-handed player is simply skipped going forward.
		// If the current player has already finished their turn (their keesh
		// window is open), that turn is used up, so the final round starts with
		// the next player and the current player gets the last turn.
		const turnFinished = game.keeshWindow && game.keeshWindow.playerId === currentPlayer(game).id;
		if (turnFinished) {
			game.keeshWindow = null;
			let nextIndex = game.currentPlayerIndex;
			do {
				nextIndex = (nextIndex + 1) % game.players.length;
			} while (
				nextIndex !== game.currentPlayerIndex &&
				(game.players[nextIndex].id === player.id || game.players[nextIndex].hand.every((c) => c === null))
			);
			game.currentPlayerIndex = nextIndex;
			game.drawnCard = null;
			game.drawnAction = null;
		}
		callKeeshAutomatic(game, player, true, { anchorId: currentPlayer(game).id, advanceTurn: false });
		return;
	}
	const ms = keeshWindowMs(game);
	game.keeshWindow = { playerId: player.id, expiresAt: Date.now() + ms };
	log(game, `${player.name} has no cards left — they can call keesh for the bonus!`);
	broadcastState(game);
	setTimeout(() => {
		if (game.keeshWindow && game.keeshWindow.playerId === player.id) {
			game.keeshWindow = null;
			if (!game.keeshCallerId) {
				callKeeshAutomatic(game, player, true);
				broadcastState(game);
			}
		}
	}, ms);
}

function snapCard(game, socket, targetPlayerId, cardIndex) {
	const snapper = game.players.find((p) => p.id === socket.id);
	if (!snapper) return;
	if (game.status !== 'playing') {
		socket.emit('error', 'Game not in progress');
		return;
	}
	// Snaps are allowed mid-turn (e.g. while someone picks a card to peek, spy or
	// swap), but not while a snapper is choosing a card to give away.
	if (game.pendingChoice?.type === 'snapGive') {
		socket.emit('error', 'Wait for the current snap to finish');
		return;
	}
	if (game.discardPile.length === 0) {
		socket.emit('error', 'Nothing to snap yet');
		return;
	}
	if (game.keeshCallerId && snapper.id === game.keeshCallerId) {
		socket.emit('error', 'Your hand is frozen — you called Keesh');
		return;
	}
	if (snapper.snapBlockedAt === game.discardCount) {
		socket.emit('error', 'You snapped wrong on this card — wait for the next discard to snap again');
		return;
	}
	const targetRank = game.discardPile[game.discardPile.length - 1].rank;
	const target = game.players.find((p) => p.id === targetPlayerId);
	if (!target || cardIndex < 0 || cardIndex >= target.hand.length) {
		socket.emit('error', 'Invalid snap target');
		return;
	}
	if (game.keeshCallerId && target.id === game.keeshCallerId) {
		socket.emit('error', "Can't snap from the Keesh caller's frozen hand");
		return;
	}
	const card = target.hand[cardIndex];
	if (!card) {
		socket.emit('error', 'Empty slot');
		return;
	}
	// The opponent card someone picked for a queen or red-king swap is reserved
	// until they finish or decline the swap.
	const choice = game.pendingChoice;
	if (
		(choice?.type === 'blindSwap' || choice?.type === 'lookyLookySwap') &&
		choice.targetPlayerId === target.id &&
		choice.targetCardIndex === cardIndex
	) {
		socket.emit('error', 'That card is reserved for a swap in progress');
		return;
	}
	if (card.rank !== targetRank) {
		ensureDeck(game);
		if (game.deck.length === 0) {
			socket.emit('error', 'No cards to draw as penalty');
			return;
		}
		snapper.snapBlockedAt = game.discardCount;
		const penalty = game.deck.pop();
		addCardToHand(snapper, penalty);
		snapper.gotPenaltyThisRound = true;
		log(game, `${snapper.name} snapped wrong — tried ${cardLabel(card)} from ${target.name}'s slot ${cardIndex + 1} (not a match!)`);
		for (const p of game.players) {
			p.socket.emit('snapPenalty', { snapper: snapper.name, card, targetName: target.name, cardIndex });
		}
		broadcastState(game);
		return;
	}
	const endGameAfterResolution = !!game.pendingEndGame;
	if (game.pendingEndGame) {
		clearTimeout(game.pendingEndGame.timer);
		game.pendingEndGame = null;
	}
	removeCardFromHand(target, cardIndex);
	// A snapped card doesn't count as a discard, so it doesn't lift snap blocks.
	game.discardPile.push(card);
	log(game, `${snapper.name} snapped ${cardLabel(card)} from ${target.name}'s card ${cardIndex + 1}`);
	// When snapping someone else's card, the snapper gives them a card back, so
	// the target is never really out of cards; only a self-snap can empty a hand.
	if (target.id === snapper.id) checkAutomaticKeesh(game, target);
	if (target.id !== snapper.id && game.status === 'playing') {
		const previousPlayerIndex = game.currentPlayerIndex;
		const savedKeeshWindow = game.keeshWindow;
		const savedDrawnCard = game.drawnCard;
		const savedDrawnAction = game.drawnAction;
		const savedPendingChoice = game.pendingChoice;
		game.currentPlayerIndex = game.players.findIndex((p) => p.id === snapper.id);
		game.drawnCard = null;
		game.drawnAction = null;
		game.keeshWindow = null;
		game.pendingChoice = {
			playerId: snapper.id,
			type: 'snapGive',
			targetPlayerId: target.id,
			targetSlotIndex: cardIndex,
			previousPlayerIndex,
			savedKeeshWindow,
			savedDrawnCard,
			savedDrawnAction,
			savedPendingChoice,
			endGameAfterResolution
		};
		log(game, `${snapper.name} snapped a card and must click one of their own cards to give to ${target.name}`);
		broadcastState(game);
		return;
	}
	if (endGameAfterResolution) {
		endGame(game);
		broadcastState(game);
		return;
	}
	// If we were in the final snap window and keesh was called, restart it
	if (endGameAfterResolution === true && game.keeshCallerId && game.status === 'playing') {
		startEndGameDelay(game);
	}
	broadcastState(game);
}

function selectSnapGiveCard(game, socket, cardIndex) {
	const snapper = game.players.find((p) => p.id === socket.id);
	if (!snapper) return;
	if (game.status !== 'playing') {
		socket.emit('error', 'Game not in progress');
		return;
	}
	if (currentPlayer(game).id !== snapper.id) {
		socket.emit('error', 'Not your turn');
		return;
	}
	const choice = game.pendingChoice;
	if (!choice || choice.type !== 'snapGive' || choice.playerId !== snapper.id) {
		socket.emit('error', 'No snap give in progress');
		return;
	}
	if (cardIndex < 0 || cardIndex >= snapper.hand.length || snapper.hand[cardIndex] === null) {
		socket.emit('error', 'Invalid card');
		return;
	}
	const target = game.players.find((p) => p.id === choice.targetPlayerId);
	if (!target) {
		socket.emit('error', 'Target player not found');
		return;
	}
	const card = snapper.hand[cardIndex];
	removeCardFromHand(snapper, cardIndex);
	target.hand[choice.targetSlotIndex] = card;
	target.knownCards[choice.targetSlotIndex] = false;
	// Hand the interrupted player back whatever action they were in the middle of.
	game.pendingChoice = choice.savedPendingChoice || null;
	log(game, `${snapper.name} gave a card to ${target.name}'s slot ${choice.targetSlotIndex + 1}`);
	game.currentPlayerIndex = choice.previousPlayerIndex;
	if (choice.savedDrawnCard) {
		game.drawnCard = choice.savedDrawnCard;
		game.drawnAction = choice.savedDrawnAction || null;
	}
	if (choice.endGameAfterResolution) {
		endGame(game);
		broadcastState(game);
		return;
	}
	// If we were in the final snap window and keesh was called, restart it
	if (choice.endGameAfterResolution === true && game.keeshCallerId && game.status === 'playing') {
		startEndGameDelay(game);
	}
	if (choice.savedKeeshWindow && choice.savedKeeshWindow.expiresAt > Date.now()) {
		game.keeshWindow = choice.savedKeeshWindow;
		const remaining = choice.savedKeeshWindow.expiresAt - Date.now();
		setTimeout(() => {
			if (game.keeshWindow && game.keeshWindow.playerId === choice.savedKeeshWindow.playerId) {
				game.keeshWindow = null;
				nextPlayer(game);
				broadcastState(game);
			}
		}, remaining);
	} else if (choice.savedKeeshWindow) {
		nextPlayer(game);
	}
	// Check after restoring the interrupted turn so an out-of-turn keesh sees
	// whether the current player's turn was already finished.
	checkAutomaticKeesh(game, snapper);
	broadcastState(game);
}

function _callKeesh(game, player, { anchorId = player.id, advanceTurn = true, automatic = false } = {}) {
	if (game.keeshCallerId) return;
	game.keeshWindow = null;
	game.keeshCallerId = player.id;
	game.keeshRoundAnchorId = anchorId;
	if (automatic) {
		log(game, `${player.name} has no cards left — automatic keesh called!`);
	} else {
		log(game, `${player.name} called keesh!`);
	}
	for (const p of game.players) {
		p.socket.emit('keeshCalled', { callerName: player.name, automatic });
	}
	if (advanceTurn) {
		game.currentPlayerIndex = game.players.findIndex((p) => p.id === player.id);
		nextPlayer(game);
	}
	broadcastState(game);
}

function passKeesh(game, socket) {
	const player = game.players.find((p) => p.id === socket.id);
	if (!player) return;
	if (game.status !== 'playing') {
		socket.emit('error', 'Game not in progress');
		return;
	}
	if (!game.keeshWindow || game.keeshWindow.playerId !== player.id) {
		socket.emit('error', 'No keesh window to pass');
		return;
	}
	if (game.keeshCallerId) {
		socket.emit('error', 'Keesh already called');
		return;
	}
	game.keeshWindow = null;
	if (player.hand.every((c) => c === null)) {
		callKeeshAutomatic(game, player, true);
		return;
	}
	log(game, `${player.name} passed on keesh`);
	nextPlayer(game);
	broadcastState(game);
}

function callKeesh(game, socket) {
	const player = game.players.find((p) => p.id === socket.id);
	if (!player) return;
	if (game.status !== 'playing') {
		socket.emit('error', 'Game not in progress');
		return;
	}
	if (game.keeshCallerId) {
		socket.emit('error', 'Keesh already called');
		return;
	}
	if (game.keeshWindow && game.keeshWindow.playerId === player.id) {
		game.keeshWindow = null;
		_callKeesh(game, player);
		return;
	}
	if (currentPlayer(game).id !== player.id) {
		socket.emit('error', 'Only the current player can call keesh');
		return;
	}
	_callKeesh(game, player);
}

function callKeeshAutomatic(game, player, noBonus = false, options = {}) {
	if (game.status !== 'playing' || game.keeshCallerId) return;
	game.automaticKeesh = noBonus;
	_callKeesh(game, player, { anchorId: player.id, advanceTurn: true, automatic: true, ...options });
}

function endGame(game) {
	game.status = 'finished';
	game.keeshWindow = null;
	if (game.pendingEndGame) {
		clearTimeout(game.pendingEndGame.timer);
		game.pendingEndGame = null;
	}
	const scores = {};
	for (const p of game.players) {
		scores[p.id] = p.hand.reduce((sum, card) => sum + (card ? cardPoints(card) : 0), 0);
	}
	// Keesh is decided on normal hand points, before the 40 rule is applied.
	const keeshScores = { ...scores };
	if (game.rules.fortyRule) {
		for (const p of game.players) {
			const cards = p.hand.filter((c) => c !== null);
			// Not available to anyone who took a penalty card this round, even if
			// they've since got back down to 4 cards.
			if (cards.length !== 4 || p.gotPenaltyThisRound) continue;
			const fortyTotal = cards.reduce((sum, c) => sum + (c.rank === 'Joker' ? 13 : cardPoints(c)), 0);
			if (fortyTotal >= 40) {
				// Calling keesh yourself only earns a flat -20.
				scores[p.id] = p.id === game.keeshCallerId ? -20 : -fortyTotal;
				log(game, `${p.name} has 4 cards worth ${fortyTotal} — 40 rule makes it ${scores[p.id]}!`);
			}
		}
	}
	if (game.rules.tripleJ) {
		for (const p of game.players) {
			const cards = p.hand.filter((c) => c !== null);
			const jokers = cards.filter((c) => c.rank === 'Joker').length;
			const allJacks = cards.every((c) => c.rank === 'J' || c.rank === 'Joker');
			if (p.gotPenaltyThisRound || cards.length < 3 || cards.length > 4 || !allJacks || jokers > 1) continue;
			scores[p.id] *= 10;
			log(game, `${p.name} has TripleJ — their hand scores ${scores[p.id]}!`);
		}
	}
	if (game.keeshCallerId && !game.automaticKeesh) {
		const caller = game.players.find((p) => p.id === game.keeshCallerId);
		const lowestScore = Math.min(...Object.values(keeshScores));
		const lowestPlayers = game.players.filter((p) => keeshScores[p.id] === lowestScore);
		const callerWins = caller && lowestPlayers.length === 1 && lowestPlayers[0].id === caller.id;
		if (callerWins) {
			scores[caller.id] -= 5;
			log(game, `${caller.name} wins keesh and gets the Bettina bonus!`);
		} else {
			scores[caller.id] += 5;
			log(game, `${caller.name} loses keesh and gets the Pants penalty.`);
		}
	}
	game.automaticKeesh = false;
	game.finalScores = scores;
	for (const p of game.players) {
		let total = (game.totalScores[p.id] || 0) + scores[p.id];
		if (game.rules.sixtyNine && (total === 96 || total === 69)) {
			const flipped = total === 96 ? 69 : 96;
			log(game, `${p.name} hit ${total} — 69 rule flips it to ${flipped}!`);
			total = flipped;
		} else if (game.rules.hundredRule && total === 100) {
			log(game, `${p.name} hit exactly 100 — 100 rule drops it to 50!`);
			total = 50;
		}
		game.totalScores[p.id] = total;
	}
	const maxTotal = Math.max(...game.players.map((p) => game.totalScores[p.id]));
	if (maxTotal >= 100) {
		const minTotal = Math.min(...game.players.map((p) => game.totalScores[p.id]));
		game.matchWinnerIds = game.players.filter((p) => game.totalScores[p.id] === minTotal).map((p) => p.id);
		log(
			game,
			`Match over — ${game.matchWinnerIds
				.map((id) => game.players.find((p) => p.id === id)?.name)
				.join(' and ')} wins!`
		);
	}
	broadcastState(game);
}

function startNextRound(game, resetTotals = false) {
	admitWaitingPlayers(game);
	game.ruleProposal = null;
	if (resetTotals) {
		game.totalScores = {};
		for (const p of game.players) {
			game.totalScores[p.id] = 0;
		}
		game.matchWinnerIds = null;
	}
	game.deck = shuffle(buildDeck(game.players.length, game.rules));
	for (const p of game.players) {
		p.hand = game.deck.splice(0, HAND_SIZE);
		p.knownCards = new Array(HAND_SIZE).fill(false);
		p.looked = false;
		p.gotPenaltyThisRound = false;
	}
	game.discardPile = [];
	game.dealerIndex = (game.dealerIndex + 1) % game.players.length;
	game.currentPlayerIndex = (game.dealerIndex + 1) % game.players.length;
	game.drawnCard = null;
	game.drawnAction = null;
	game.pendingChoice = null;
	game.keeshCallerId = null;
	game.keeshRoundAnchorId = null;
	game.finalScores = null;
	game.keeshWindow = null;
	if (game.pendingEndGame) {
		clearTimeout(game.pendingEndGame.timer);
		game.pendingEndGame = null;
	}
	game.status = 'looking';
	log(game, `${game.players[game.dealerIndex].name} deals. ${game.players[game.currentPlayerIndex].name} goes first.`);
	broadcastState(game);
}

export default function injectSocketIO(server) {
	const io = new Server(server);
	io.on('connection', (socket) => {
		socket.on('join', ({ roomId, playerName, playerId }) => {
			const game = getOrCreateGame(roomId);
			addPlayer(game, socket, playerName, playerId);
		});
		socket.on('removePlayer', ({ targetPlayerId }) => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) removePlayer(game, socket, targetPlayerId);
		});
		socket.on('start', () => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) startGame(game, socket);
		});
		socket.on('look', ({ cardIndex }) => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) lookAtCard(game, socket, cardIndex);
		});
		socket.on('draw', () => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) drawCard(game, socket);
		});
		socket.on('discardDrawn', () => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) discardDrawn(game, socket);
		});
		socket.on('swap', ({ cardIndex }) => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) swapCard(game, socket, cardIndex);
		});
		socket.on('peek', ({ cardIndex }) => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) peekCard(game, socket, cardIndex);
		});
		socket.on('spy', ({ targetPlayerId, cardIndex }) => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) spyCard(game, socket, targetPlayerId, cardIndex);
		});
		socket.on('blindSwap', () => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) blindSwap(game, socket);
		});
		socket.on('lookyLookySwap', () => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) lookyLookySwap(game, socket);
		});
		socket.on('selectSwapOwnCard', ({ cardIndex }) => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) selectSwapOwnCard(game, socket, cardIndex);
		});
		socket.on('selectSwapOpponentCard', ({ targetPlayerId, cardIndex }) => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) selectSwapOpponentCard(game, socket, targetPlayerId, cardIndex);
		});
		socket.on('resolveLookyLookySwap', ({ swap }) => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) resolveLookyLookySwap(game, socket, swap);
		});
		socket.on('selectSnapGiveCard', ({ cardIndex }) => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) selectSnapGiveCard(game, socket, cardIndex);
		});
		socket.on('snap', ({ targetPlayerId, cardIndex }) => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) snapCard(game, socket, targetPlayerId, cardIndex);
		});
		socket.on('skipAction', () => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) skipAction(game, socket);
		});
		socket.on('keesh', () => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) callKeesh(game, socket);
		});
		socket.on('passKeesh', () => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) passKeesh(game, socket);
		});
		socket.on('chatMessage', ({ text }) => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) chatMessage(game, socket.id, text);
		});
		socket.on('nextRound', () => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game && game.status === 'finished' && !game.matchWinnerIds) startNextRound(game, false);
		});
		socket.on('newMatch', () => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game && game.status === 'finished' && game.matchWinnerIds) startNextRound(game, true);
		});
		socket.on('proposeRule', ({ rule, value }) => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) proposeRuleChange(game, socket, rule, value);
		});
		socket.on('voteRule', ({ approve }) => {
			const roomId = socketRoom.get(socket.id);
			if (!roomId) return;
			const game = games.get(roomId);
			if (game) voteRuleChange(game, socket, approve);
		});
		socket.on('leave', () => {
			removeSocketFromGame(socket);
		});
		socket.on('disconnect', () => {
			removeSocketFromGame(socket);
		});
	});
}
