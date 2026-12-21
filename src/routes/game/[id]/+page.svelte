<script lang="ts">
	import { page } from '$app/state';
	import { goto } from '$app/navigation';
	import { getSocket } from '$lib/socket';
	import { type Card, cardName, cardPoints } from '$lib/cards';
	import CardComponent from '$lib/components/Card.svelte';
	import { onMount, onDestroy } from 'svelte';
	import type { Socket } from 'socket.io-client';

	type PlayerPublic = {
		id: string;
		name: string;
		handCount: number;
		handSlots: boolean[];
		looked: boolean;
		isCurrent: boolean;
		disconnected: boolean;
		score: number | null;
	};

	type DrawnAction = 'peek' | 'spy' | 'blindSwap' | 'lookyLookySwap' | null;

	type PendingChoice =
		| { type: 'peek'; playerId: string; cardIndex: number | null }
		| { type: 'spy'; playerId: string; targetPlayerId: string | null; targetCardIndex: number | null }
		| {
				type: 'blindSwap';
				playerId: string;
				targetPlayerId: string | null;
				targetCardIndex: number | null;
				ownCardIndex: number | null;
		  }
		| {
				type: 'lookyLookySwap';
				playerId: string;
				targetPlayerId: string | null;
				targetCardIndex: number | null;
				targetCard?: Card;
				ownCardIndex: number | null;
		  }
		| {
				type: 'snapGive';
				playerId: string;
				targetPlayerId: string;
				targetSlotIndex: number;
				previousPlayerIndex?: number;
				savedKeeshWindow?: KeeshWindow | null;
		  };

	type RuleKey = 'fortyRule' | 'sixtyNine' | 'hundredRule' | 'joker' | 'tripleJ' | 'slowPlay';
	type Rules = Record<RuleKey, boolean>;
	type RuleProposal = { rule: RuleKey; value: boolean; proposerId: string; approvals: string[] };

	const HOUSE_RULES: { key: RuleKey; name: string; description: string }[] = [
		{ key: 'fortyRule', name: '40 rule', description: '4 cards worth 40+ at the end of a round score that many negative points (Joker counts +13), or a flat -20 if you called keesh. Not available if you took a penalty card that round' },
		{ key: 'sixtyNine', name: '69 rule', description: 'A total of 96 after a round flips to 69, and 69 flips to 96' },
		{ key: 'hundredRule', name: '100 rule', description: 'A total of exactly 100 after a round drops to 50' },
		{ key: 'joker', name: 'Joker', description: 'One Joker is added to the deck, worth -2 points' },
		{ key: 'tripleJ', name: 'TripleJ', description: 'A final hand of only 3 or 4 Jacks (one can be the Joker) scores 10× its points. Not available if you took a penalty card that round' },
		{ key: 'slowPlay', name: 'Slow play', description: 'Every timer is doubled (20-second keesh and final snap windows, 6-second peeks), and each turn is followed by at least a 5-second pause' }
	];

	type KeeshWindow = {
		playerId: string;
		expiresAt: number;
	};

	type ChatMessage = {
	playerId: string;
	name: string;
	text: string;
	timestamp: number;
};

type GameState = {
		id: string;
		status: 'waiting' | 'looking' | 'playing' | 'finished';
		myPlayerId: string;
		waitingToJoin: boolean;
		waitingPlayers: { id: string; name: string }[];
		myHand: (Card | null)[];
		myKnownCards: boolean[];
		drawnCard: Card | null;
		drawnAction: DrawnAction;
		pendingChoice: PendingChoice | null;
		nextTurnInMs: number;
		players: PlayerPublic[];
		currentPlayerId: string | null;
		dealerPlayerId: string | null;
		keeshCallerId: string | null;
		discardPileTop: Card | null;
		finalScores: Record<string, number> | null;
		totalScores: Record<string, number>;
		matchWinnerIds: string[] | null;
		keeshWindow: KeeshWindow | null;
		rules: Rules;
		ruleProposal: RuleProposal | null;
		pendingEndGame: { endsAt: number } | null;
		revealedHands: { id: string; name: string; hand: (Card | null)[] }[] | null;
		log: string[];
	chat: ChatMessage[];
	};

	let roomId = $derived(page.params.id);
	let playerName = $derived(page.url.searchParams.get('name') || 'Player');
	let playerId = $derived(page.url.searchParams.get('pid') || '');

	let gameState: GameState | null = $state(null);
	let connected = $state(false);
	let client: Socket | null = $state(null);
	let selectMode: 'peek' | 'spy' | null = $state(null);
	let spyResult: { playerId: string; cardIndex: number; card: Card } | null = $state(null);
	let peekReveal: { cardIndex: number; card: Card } | null = $state(null);
	let nameTaken = $state(false);
	let nameInput = $state('');
	let spyNotify: { cardIndex: number; spiedBy: string } | null = $state(null);
	let swapHighlights: { playerId: string; cardIndex: number }[] = $state([]);
	let swapHighlightTimer: ReturnType<typeof setTimeout> | null = null;
	let keeshCalledBy: string | null = $state(null);
	let keeshCalledAutomatic = $state(false);
	let swapNotify: { cardIndex: number; swappedBy: string } | null = $state(null);
	let pendingEndGameCountdown = $state(0);
	let nextTurnCountdown = $state(0);
	let largeText = $state(false);
	let drawnCardInfo: Card | null = $state(null);
	let confirmRemovePlayerId: string | null = $state(null);
	let snapPending: { playerId: string; cardIndex: number } | null = $state(null);
	let snapPendingTimer: ReturnType<typeof setTimeout> | null = null;
	let confirmKeesh = $state(false);
	let snapPenaltyNotify: { snapper: string; card: Card; targetName: string; cardIndex: number } | null = $state(null);
let chatOpen = $state(false);
let chatInput = $state('');
let chatUnreadCount = $state(0);
let chatLastSeenTimestamp = $state(0);

	function slowFactor() {
		return gameState?.rules?.slowPlay ? 2 : 1;
	}

	function toggleLargeText() {
		largeText = !largeText;
		localStorage.setItem('keesh-large-text', largeText ? '1' : '0');
	}

	// Larger text is a per-player choice: scale the whole page (text and cards)
	$effect(() => {
		document.documentElement.style.fontSize = largeText ? '125%' : '';
		return () => {
			document.documentElement.style.fontSize = '';
		};
	});

	// Slow play pause between turns: count down locally from the server's remaining time
	$effect(() => {
		const ms = gameState?.nextTurnInMs ?? 0;
		if (ms <= 0) {
			nextTurnCountdown = 0;
			return;
		}
		const endsAt = Date.now() + ms;
		const update = () => {
			// Use a local value: reading nextTurnCountdown here would make this
			// effect depend on it and restart the countdown on every tick.
			const left = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
			nextTurnCountdown = left;
			if (left === 0) clearInterval(interval);
		};
		const interval = setInterval(update, 250);
		update();
		return () => clearInterval(interval);
	});

	onMount(async () => {
		largeText = localStorage.getItem('keesh-large-text') === '1';
		const socket = await getSocket();
		client = socket;
		if (!socket) return;
		if (socket.connected) {
			connected = true;
			socket.emit('join', { roomId, playerName, playerId });
		}
		socket.on('connect', () => {
			connected = true;
			socket.emit('join', { roomId, playerName, playerId });
		});
		socket.on('snapPenalty', (data) => {
			snapPenaltyNotify = data;
			setTimeout(() => { snapPenaltyNotify = null; }, 4000 * slowFactor());
		});
		socket.on('disconnect', () => {
			connected = false;
		});
		socket.on('state', (s: GameState) => {
			if (gameState && s.currentPlayerId !== gameState.currentPlayerId) {
				spyResult = null;
			}
			const newMessages = s.chat.filter(
				(m) => m.timestamp > chatLastSeenTimestamp && m.playerId !== s.myPlayerId
			);
			if (!chatOpen && newMessages.length > 0) {
				chatUnreadCount = newMessages.length;
			}
			gameState = s;
		});
		socket.on('spyResult', (r: { playerId: string; cardIndex: number; card: Card; duration: number }) => {
			spyResult = r;
			setTimeout(() => { spyResult = null; }, r.duration);
		});
		socket.on('peekReveal', (r: { cardIndex: number; card: Card; duration: number }) => {
			peekReveal = { cardIndex: r.cardIndex, card: r.card };
			setTimeout(() => { peekReveal = null; }, r.duration);
		});
		socket.on('nameTaken', () => {
			nameTaken = true;
			nameInput = playerName;
		});
		socket.on('spyNotify', (r: { cardIndex: number; spiedBy: string }) => {
			spyNotify = r;
			setTimeout(() => { spyNotify = null; }, 4000 * slowFactor());
		});
		socket.on('swapHighlight', (slots: { playerId: string; cardIndex: number }[]) => {
			swapHighlights = slots;
			if (swapHighlightTimer) clearTimeout(swapHighlightTimer);
			swapHighlightTimer = setTimeout(() => { swapHighlights = []; }, 4000 * slowFactor());
		});
		socket.on('keeshCalled', (r: { callerName: string; automatic?: boolean }) => {
			keeshCalledBy = r.callerName;
			keeshCalledAutomatic = !!r.automatic;
			setTimeout(() => { keeshCalledBy = null; }, 6000 * slowFactor());
		});
		socket.on('swapNotify', (r: { cardIndex: number; swappedBy: string }) => {
			swapNotify = r;
		});
		socket.on('error', (msg: string) => {
			alert(msg);
		});
	});

	onDestroy(() => {
		if (!client) return;
		client.off('connect');
		client.off('disconnect');
		client.off('state');
		client.off('spyResult');
		client.off('peekReveal');
		client.off('nameTaken');
		client.off('spyNotify');
		client.off('swapHighlight');
		client.off('keeshCalled');
		client.off('swapNotify');
		client.off('error');
		client.off('snapPenalty');
	});

	$effect(() => {
		const g = gameState;
		const pending = g?.pendingEndGame;
		if (!pending) {
			pendingEndGameCountdown = 0;
			return;
		}
		const update = () => {
			pendingEndGameCountdown = Math.max(0, Math.ceil((pending.endsAt - Date.now()) / 1000));
		};
		update();
		const interval = setInterval(update, 1000);
		return () => clearInterval(interval);
	});

	function start() {
		client?.emit('start');
	}

	function callKeeshConfirmed() {
		confirmKeesh = false;
		client?.emit('keesh');
	}

	function removePlayer(targetPlayerId: string) {
		client?.emit('removePlayer', { targetPlayerId });
	}

	function look(cardIndex: number) {
		client?.emit('look', { cardIndex });
	}

	function draw() {
		client?.emit('draw');
	}

	function discardDrawn() {
		spyResult = null;
		client?.emit('discardDrawn');
	}

	function swap(cardIndex: number) {
		spyResult = null;
		client?.emit('swap', { cardIndex });
	}

	function peek(cardIndex: number) {
		client?.emit('peek', { cardIndex });
	}

	function spy(targetPlayerId: string, cardIndex: number) {
		client?.emit('spy', { targetPlayerId, cardIndex });
	}

	function blindSwap() {
		spyResult = null;
		client?.emit('blindSwap');
	}

	function lookyLookySwap() {
		spyResult = null;
		client?.emit('lookyLookySwap');
	}

	function selectSwapOwnCard(cardIndex: number) {
		client?.emit('selectSwapOwnCard', { cardIndex });
	}

	function selectSwapOpponentCard(targetPlayerId: string, cardIndex: number) {
		client?.emit('selectSwapOpponentCard', { targetPlayerId, cardIndex });
	}

	function selectSnapGiveCard(cardIndex: number) {
		client?.emit('selectSnapGiveCard', { cardIndex });
	}

	function resolveLookyLookySwap(swap: boolean) {
		spyResult = null;
		client?.emit('resolveLookyLookySwap', { swap });
	}

	function snap(targetPlayerId: string, cardIndex: number) {
		client?.emit('snap', { targetPlayerId, cardIndex });
	}

	function callKeesh() {
		confirmKeesh = true;
	}

	function passKeesh() {
		client?.emit('passKeesh');
	}

	function sendChat() {
		const text = chatInput.trim();
		if (!text || text.length > 200) return;
		client?.emit('chatMessage', { text });
		chatInput = '';
	}

	function toggleChat() {
		chatOpen = !chatOpen;
		if (chatOpen) {
			chatUnreadCount = 0;
			chatLastSeenTimestamp = Date.now();
		}
	}

	function proposeRule(rule: RuleKey, value: boolean) {
		client?.emit('proposeRule', { rule, value });
	}

	function voteRule(approve: boolean) {
		client?.emit('voteRule', { approve });
	}

	function ruleName(rule: RuleKey) {
		return HOUSE_RULES.find((r) => r.key === rule)?.name ?? rule;
	}

	// There are no accounts, so the top donor is recognised by the start of their name
	const TOP_DONOR_NAME = 'yvette';
	function isTopDonor(name: string) {
		return name.trim().toLowerCase().startsWith(TOP_DONOR_NAME);
	}

	// Players in turn order starting with whoever plays after me, so I'm last (on the right)
	function seatOrder<T extends { id: string }>(players: T[], myId: string | null | undefined): T[] {
		const me = players.findIndex((p) => p.id === myId);
		if (me === -1) return players;
		return [...players.slice(me + 1), ...players.slice(0, me + 1)];
	}

	function nextRound() {
		client?.emit('nextRound');
	}

	function newMatch() {
		client?.emit('newMatch');
	}

	function leaveRoom() {
		client?.emit('leave');
		goto('/');
	}

	function skipAction() {
		client?.emit('skipAction');
	}

	function rejoinWithName() {
		if (!nameInput.trim()) return;
		nameTaken = false;
		client?.emit('join', { roomId, playerName: nameInput.trim() });
	}

	function handleOwnCardClick(cardIndex: number) {
		const g = gameState;
		if (!g) return;
		if (g.status === 'looking') {
			look(cardIndex);
			return;
		}
		const choice = g.pendingChoice;
		if (choice?.type === 'snapGive') {
			selectSnapGiveCard(cardIndex);
			return;
		}
		if (choice?.type === 'peek') {
			peek(cardIndex);
			return;
		}
		if (choice?.type === 'blindSwap' && choice.targetPlayerId !== null && choice.ownCardIndex === null) {
			selectSwapOwnCard(cardIndex);
			return;
		}
		if (choice?.type === 'lookyLookySwap' && choice.targetPlayerId !== null && choice.ownCardIndex === null) {
			selectSwapOwnCard(cardIndex);
			return;
		}
		if (g.status !== 'playing') return;
		if (g.drawnCard && g.currentPlayerId === g.myPlayerId) {
			swap(cardIndex);
		} else {
			snap(g.myPlayerId, cardIndex);
		}
	}

	function handleOpponentCardClick(playerId: string, cardIndex: number) {
		const g = gameState;
		if (!g || g.status !== 'playing') return;
		const choice = g.pendingChoice;
		if (choice?.type === 'snapGive') return;
		if (choice?.type === 'spy') {
			spy(playerId, cardIndex);
			return;
		}
		if (choice?.type === 'blindSwap' && choice.targetPlayerId === null) {
			selectSwapOpponentCard(playerId, cardIndex);
			return;
		}
		if (choice?.type === 'lookyLookySwap' && choice.targetPlayerId === null) {
			selectSwapOpponentCard(playerId, cardIndex);
			return;
		}
		if (selectMode === 'spy') {
			spy(playerId, cardIndex);
			selectMode = null;
			return;
		}
		// Double-tap to snap
		if (snapPending && snapPending.playerId === playerId && snapPending.cardIndex === cardIndex) {
			if (snapPendingTimer) clearTimeout(snapPendingTimer);
			snapPending = null;
			snapPendingTimer = null;
			snap(playerId, cardIndex);
			return;
		}
		if (snapPendingTimer) clearTimeout(snapPendingTimer);
		snapPending = { playerId, cardIndex };
		snapPendingTimer = setTimeout(() => { snapPending = null; snapPendingTimer = null; }, 2000);
	}

	function isMyTurn() {
		return gameState?.currentPlayerId === gameState?.myPlayerId;
	}

	function statusText() {
		const g = gameState;
		if (!g) return 'Connecting...';
		if (g.status === 'waiting') return 'Waiting for players';
		if (g.status === 'looking') {
			const me = g.players.find((p) => p.id === g.myPlayerId);
			return me?.looked ? 'Waiting for others to look at their cards' : 'Look at one card to start';
		}
		if (g.status === 'finished') {
			if (g.matchWinnerIds && g.matchWinnerIds.length > 0) return 'Game over — scores below';
			return 'Round over — scores below';
		}
		if (g.pendingEndGame) return `Final snap window: ${pendingEndGameCountdown} seconds left`;
		if (!isMyTurn()) return `Waiting for ${g.players.find((p) => p.id === g.currentPlayerId)?.name ?? '...'}`;
		const choice = g.pendingChoice;
		if (choice?.type === 'snapGive') {
			return `Choose a card to give to ${playerNameById(choice.targetPlayerId)}`;
		}
			if (choice?.type === 'blindSwap') {
			if (choice.targetPlayerId === null) return 'Select an opponent face-down card to swap';
			return 'Select one of your face-down cards to swap';
		}
		if (choice?.type === 'lookyLookySwap') {
			if (choice.targetCardIndex === null) return 'Select an opponent face-down card to swap';
			if (choice.ownCardIndex === null) return 'Select one of your face-down cards to swap';
			return 'Swap or decline the opponent card?';
		}
		if (g.keeshWindow?.playerId === g.myPlayerId) return 'Call Keesh now or pass';
		if (g.drawnCard) return 'Your turn: choose an action with the drawn card';
		if (nextTurnCountdown > 0) return `Your turn starts in ${nextTurnCountdown}…`;
		return 'Your turn: draw a card';
	}

	function actionLabel(action: DrawnAction): string {
		switch (action) {
			case 'peek':
				return 'Peek at your own card';
			case 'spy':
				return 'Spy on an opponent';
			case 'blindSwap':
				return 'Blind swap (discard queen)';
			case 'lookyLookySwap':
				return 'Looky-looky swap (discard red king)';
			default:
				return '';
		}
	}

	function cardAbilityText(card: Card): string {
		if (card.rank === '7' || card.rank === '8') return 'Peek at one of your own cards';
		if (card.rank === '9' || card.rank === '10') return 'Spy on an opponent card';
		if (card.rank === 'Q') return 'Blind swap with any opponent card';
		if (card.rank === 'K' && (card.suit === 'hearts' || card.suit === 'diamonds')) {
			return 'Looky-looky swap — peek at an opponent card, then choose to swap or decline';
		}
		return 'No special ability';
	}

	function cardHint(): string {
		const g = gameState;
		if (!g) return '';
		if (g.status === 'looking') return 'Click a face-down card to peek';
		const choice = g.pendingChoice;
		if (choice?.type === 'snapGive') {
			return `Click one of your cards to give to ${playerNameById(choice.targetPlayerId)}`;
		}
		if (choice?.type === 'blindSwap') {
			if (choice.targetPlayerId === null) return 'Click an opponent face-down card to swap';
			return 'Click one of your face-down cards to swap';
		}
		if (choice?.type === 'lookyLookySwap') {
			if (choice.targetCardIndex === null) return 'Click an opponent face-down card to swap';
			if (choice.ownCardIndex === null) return 'Click one of your face-down cards to swap';
			return 'Choose Swap or Decline';
		}
		if (g.status !== 'playing') return '';
		if (g.pendingEndGame) return 'Click any face-down card to snap before the game ends';
		if (selectMode) {
			if (selectMode === 'peek') return 'Click one of your face-down cards to peek';
			return 'Click an opponent face-down card to spy';
		}
		if (g.keeshWindow?.playerId === g.myPlayerId) return 'Click the green Keesh button to call keesh';
		if (g.drawnCard && g.currentPlayerId === g.myPlayerId)
			return 'Click a face-down card to swap, or discard the drawn card';
		if (!g.drawnCard && g.currentPlayerId === g.myPlayerId) return 'Draw a card, then swap or use its action';
		return 'Click any face-down card to snap';
	}

	function playerNameById(id: string): string {
		return gameState?.players.find((p) => p.id === id)?.name ?? 'Unknown';
	}

	function cardColumns<T>(items: T[]): T[][] {
		const columns: T[][] = [];
		for (let i = 0; i < items.length; i += 2) {
			const column: T[] = [items[i]];
			if (i + 1 < items.length) column.push(items[i + 1]);
			columns.push(column);
		}
		return columns;
	}
</script>



{#snippet houseRulesPanel(g: GameState)}
	{@const proposal = g.ruleProposal}
	{@const voters = g.players.filter((p) => !p.disconnected)}
	<div class="bg-black/20 rounded-lg p-4 text-left w-full mt-4">
		<p class="text-xs uppercase tracking-wider text-emerald-200 mb-2">House rules</p>
		<div class="space-y-2">
			{#each HOUSE_RULES as rule}
				<div class="flex items-start gap-3">
					<button
						type="button"
						role="switch"
						aria-checked={g.rules[rule.key]}
						aria-label={rule.name}
						disabled={!!proposal}
						onclick={() => proposeRule(rule.key, !g.rules[rule.key])}
						class="mt-0.5 shrink-0 w-10 h-6 rounded-full relative transition-colors touch-manipulation disabled:opacity-50 {g.rules[rule.key] ? 'bg-emerald-500' : 'bg-white/20'}"
					>
						<span class="absolute top-0.5 w-5 h-5 rounded-full bg-white shadow transition-all {g.rules[rule.key] ? 'left-[1.125rem]' : 'left-0.5'}"></span>
					</button>
					<div>
						<p class="font-semibold text-sm">{rule.name}</p>
						<p class="text-xs text-emerald-100/80">{rule.description}</p>
					</div>
				</div>
			{/each}
		</div>
		{#if proposal}
			<div class="mt-3 bg-amber-500/15 border border-amber-400/30 rounded-lg p-3 text-sm">
				<p>
					<strong>{playerNameById(proposal.proposerId)}</strong> wants to turn the
					<strong>{ruleName(proposal.rule)}</strong> {proposal.value ? 'on' : 'off'}
					<span class="text-emerald-200">({proposal.approvals.length}/{voters.length} agreed)</span>
				</p>
				{#if proposal.approvals.includes(g.myPlayerId)}
					<div class="flex items-center gap-2 mt-2">
						<span class="text-xs text-emerald-100/80">Waiting for everyone to agree…</span>
						{#if proposal.proposerId === g.myPlayerId}
							<button onclick={() => voteRule(false)} class="ml-auto px-3 py-1 text-xs bg-white/10 hover:bg-white/20 rounded touch-manipulation">Cancel</button>
						{/if}
					</div>
				{:else}
					<div class="flex gap-2 mt-2">
						<button onclick={() => voteRule(true)} class="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 rounded font-semibold touch-manipulation">Agree</button>
						<button onclick={() => voteRule(false)} class="px-3 py-1.5 bg-red-800/70 hover:bg-red-700 rounded font-semibold touch-manipulation">Reject</button>
					</div>
				{/if}
			</div>
		{:else}
			<p class="text-xs text-emerald-100/60 mt-3">Tap a switch to propose a change — everyone has to agree.</p>
		{/if}
	</div>
{/snippet}

<div class="min-h-screen flex flex-col bg-green-900 text-white">
	<header class="flex flex-wrap items-center justify-between gap-2 p-4 bg-black/20">
		<h1 class="font-bold text-lg">Room: {roomId}</h1>
		<div class="flex flex-wrap items-center justify-end gap-3">
			<span class="text-emerald-100">{playerName}</span>
			<button
				onclick={toggleLargeText}
				class="px-2 py-1 rounded font-bold transition-colors touch-manipulation {largeText ? 'bg-amber-400 text-black' : 'bg-black/30 hover:bg-black/40 text-emerald-100'}"
				aria-label="Larger text"
				aria-pressed={largeText}
				title="Larger text"
			>Aa</button>
			<span
				class="text-xs uppercase tracking-wider {connected ? 'text-emerald-400' : 'text-red-400'}"
			>
				{connected ? 'Online' : 'Offline'}
			</span>
			<button
				onclick={toggleChat}
				class="relative p-2 bg-black/30 hover:bg-black/40 rounded-full transition-colors touch-manipulation"
				aria-label="Chat"
			>
				<svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5 text-emerald-100" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
					<path stroke-linecap="round" stroke-linejoin="round" d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
				</svg>
				{#if chatUnreadCount > 0}
					<span class="absolute -top-1 -right-1 bg-red-500 text-white text-xs font-bold rounded-full min-w-[1.25rem] h-5 flex items-center justify-center px-1">
						{chatUnreadCount > 9 ? '9+' : chatUnreadCount}
					</span>
				{/if}
			</button>
			<button
				onclick={leaveRoom}
				class="px-3 py-1 text-xs bg-red-800/60 hover:bg-red-700 rounded transition-colors touch-manipulation"
			>Leave</button>
		</div>
	</header>

	<main class="flex-1 flex flex-col items-center p-2 sm:p-4 gap-4 sm:gap-6 overflow-auto">
		{#if nameTaken}
			<div class="bg-black/30 rounded-2xl p-8 max-w-sm w-full text-center flex flex-col gap-4">
				<p class="text-red-300 font-semibold">That name is already taken in this room.</p>
				<p class="text-emerald-100 text-sm">Choose a different name to join:</p>
				<input
					bind:value={nameInput}
					onkeydown={(e) => e.key === 'Enter' && rejoinWithName()}
					class="w-full px-3 py-2 rounded-lg bg-black/20 border border-white/20 placeholder-white/40 focus:outline-none focus:ring-2 focus:ring-emerald-400"
					placeholder="Your name"
				/>
				<button
					onclick={rejoinWithName}
					class="w-full py-2.5 bg-emerald-600 hover:bg-emerald-500 rounded-lg font-semibold transition-colors touch-manipulation"
				>Join as {nameInput || '…'}</button>
			</div>
		{:else if !gameState}
			<p class="text-emerald-100">Connecting...</p>
		{:else if gameState.waitingToJoin}
			<div class="bg-black/30 rounded-2xl p-8 max-w-sm w-full text-center flex flex-col gap-3">
				<p class="text-emerald-100 font-semibold text-lg">A round is in progress</p>
				<p class="text-emerald-200 text-sm">
					You'll be dealt in at the start of the next round, with a score equal to the average of the other players' totals.
				</p>
				<ul class="bg-black/20 rounded-lg p-3 space-y-1 text-sm">
					{#each gameState.players as player}
						<li class="flex justify-between">
							<span>{player.name}</span>
							<span class="text-emerald-200">{gameState.totalScores?.[player.id] ?? 0} pts</span>
						</li>
					{/each}
				</ul>
			</div>
		{:else if gameState.status === 'waiting'}
			<div class="text-center w-full max-w-sm">
				<p class="mb-4 text-emerald-100">Waiting for players...</p>
				<div class="bg-black/20 rounded-lg p-4 mb-6">
					<p class="text-sm text-emerald-200 mb-2">
						Joined: {gameState.players.length} player{gameState.players.length === 1 ? '' : 's'}
					</p>
					<ul class="space-y-1">
						{#each gameState.players as player}
							<li class="text-emerald-100 font-medium">
								{player.name}
								{player.id === gameState.myPlayerId ? '(you)' : ''}
							</li>
						{/each}
					</ul>
				</div>
				{#if gameState.players.length > 1}
					<button
						onclick={start}
						class="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-500 rounded-lg font-semibold shadow transition-colors touch-manipulation"
					>
						Start game
					</button>
				{/if}
				{@render houseRulesPanel(gameState)}
			</div>
		{:else if gameState.status === 'finished'}
			<div class="text-center max-w-md">
				{#if gameState.matchWinnerIds && gameState.matchWinnerIds.length > 0}
					<p class="text-emerald-100 font-bold mb-2 text-xl">
						Game over — {gameState.matchWinnerIds.map((id) => playerNameById(id)).join(' & ')} wins!
					</p>
				{:else}
					<p class="text-emerald-100 font-medium mb-4">Round over</p>
				{/if}
				<div class="space-y-2">
					{#each gameState.players as player}
						<div class="bg-black/20 rounded-lg p-3 flex items-center justify-between">
							<span class="font-bold">
								{player.name}
								{player.id === gameState.myPlayerId ? '(you)' : ''}
							</span>
							<div class="text-right text-sm">
								<div class="text-emerald-100">
									Round: {gameState.finalScores?.[player.id] ?? '-'}
								</div>
								<div class="text-emerald-200">
									Total: {gameState.totalScores?.[player.id] ?? 0}
								</div>
							</div>
							</div>
						{/each}
				</div>
				{#if gameState.revealedHands}
					<div class="mt-4 w-full">
						<p class="text-emerald-200 text-sm text-center mb-3 uppercase tracking-wider">Final hands</p>
						<div class="flex flex-wrap gap-4 justify-center">
							{#each gameState.revealedHands as rh}
								<div class="bg-black/20 rounded-xl p-3">
									<p class="font-semibold mb-2 text-sm">{rh.name}{rh.id === gameState.myPlayerId ? ' (you)' : ''}</p>
									<div class="flex flex-wrap gap-1">
										{#each rh.hand as card}
											{#if card}
												<CardComponent {card} />
											{:else}
												<div class="w-10 h-14 sm:w-12 sm:h-16 rounded border border-white/10 bg-black/10"></div>
											{/if}
										{/each}
									</div>
								</div>
							{/each}
						</div>
					</div>
				{/if}
				{#if gameState.waitingPlayers.length > 0}
					<p class="text-emerald-200 text-sm mt-4">
						Joining next round: {gameState.waitingPlayers.map((p) => p.name).join(', ')}
					</p>
				{/if}
				{#if gameState.matchWinnerIds && gameState.matchWinnerIds.length > 0}
					<button
						onclick={newMatch}
						class="mt-6 px-5 py-2.5 bg-emerald-600 hover:bg-emerald-500 rounded-lg font-semibold shadow transition-colors touch-manipulation"
					>
						New game
					</button>
				{:else}
					<button
						onclick={nextRound}
						class="mt-6 px-5 py-2.5 bg-emerald-600 hover:bg-emerald-500 rounded-lg font-semibold shadow transition-colors touch-manipulation"
					>
						Play another round
					</button>
				{/if}
				{@render houseRulesPanel(gameState)}
			</div>
		{:else}
			<p class="text-emerald-100 font-medium">{statusText()}</p>

			{#if gameState.keeshCallerId}
				<p class="text-amber-300 text-sm font-semibold">
					Keesh called by {playerNameById(gameState.keeshCallerId)} — one more round!
				</p>
			{/if}

			{#if HOUSE_RULES.some((r) => gameState!.rules[r.key])}
				<p class="text-emerald-200 text-xs">
					House rules: {HOUSE_RULES.filter((r) => gameState!.rules[r.key]).map((r) => r.name).join(' · ')}
				</p>
			{/if}

			{#if gameState.waitingPlayers.length > 0}
				<p class="text-emerald-200 text-xs">
					Joining next round: {gameState.waitingPlayers.map((p) => p.name).join(', ')}
				</p>
			{/if}

			{#if gameState.pendingEndGame}
				<div class="bg-orange-600/80 text-white rounded-lg px-4 py-2 font-bold animate-pulse text-center">
					Final snap window — {pendingEndGameCountdown} seconds left
				</div>
			{/if}

			<div class="grid grid-cols-2 gap-2 justify-items-center sm:flex sm:flex-wrap sm:justify-center">
				{#each seatOrder(gameState.players, gameState.myPlayerId) as player}
					<div
						class="relative flex flex-col justify-between bg-black/20 rounded-xl p-2 pr-8 sm:p-4 sm:pr-10 min-w-0 sm:min-w-[12rem] {player.isCurrent
							? 'ring-2 ring-emerald-400'
							: ''} {isTopDonor(player.name) ? 'top-donor' : ''}"
					>
						{#if isTopDonor(player.name)}
							<div class="pointer-events-none absolute inset-0" aria-hidden="true">
								<span class="donor-crown">👑</span>
								<span class="donor-sparkle" style="top: 45%; right: 0.4rem">✨</span>
								<span class="donor-sparkle" style="bottom: -0.5rem; right: 22%; animation-delay: 0.7s">✨</span>
								<span class="donor-sparkle" style="bottom: 0.6rem; right: 0.6rem; animation-delay: 1.4s">✨</span>
							</div>
						{/if}
						<h2 class="font-bold mb-2 flex items-center gap-2 flex-wrap">
							{player.name}
							{player.id === gameState.myPlayerId ? '(you)' : ''}
							{#if isTopDonor(player.name)}
								<span class="text-xs bg-amber-300 text-amber-950 px-1.5 py-0.5 rounded">Top donor</span>
							{/if}
							{#if gameState.totalScores[player.id] !== undefined}
								<span class="text-xs bg-emerald-500/30 text-emerald-200 px-1.5 py-0.5 rounded">
									{gameState.totalScores[player.id]} pts
								</span>
							{/if}
							{#if player.id === gameState.dealerPlayerId}
								<span class="text-xs bg-yellow-500/30 text-yellow-200 px-1.5 py-0.5 rounded">Dealer</span>
							{/if}
							{#if player.disconnected}
								<span class="text-xs bg-red-500/30 text-red-300 px-1.5 py-0.5 rounded">Away</span>
							{/if}
						</h2>
						<button
							onclick={() => (confirmRemovePlayerId = player.id)}
							class="absolute top-1 right-1 w-6 h-6 flex items-center justify-center bg-red-600/80 hover:bg-red-500 text-white rounded-full text-sm font-bold leading-none touch-manipulation"
							aria-label="Remove {player.name}"
						>
							×
						</button>
						{#if player.id === gameState.myPlayerId}
							<div class="flex flex-row gap-1">
								{#each cardColumns(gameState.myHand) as column, colIndex}
									<div class="flex flex-col gap-1">
										{#each column as card, rowIndex}
											{@const i = colIndex * 2 + rowIndex}
											{#if card === null}
												<div
													class="w-10 h-14 sm:w-12 sm:h-16 rounded border border-white/10 bg-black/10 flex items-center justify-center"
													aria-label="Empty slot {i + 1}"
												>
													<span class="text-xs text-white/50">{i + 1}</span>
												</div>
											{:else}
												<button
													onclick={() => handleOwnCardClick(i)}
													class="w-10 h-14 sm:w-12 sm:h-16 bg-blue-700 rounded border hover:bg-blue-500 transition-all flex flex-col items-center justify-center touch-manipulation {swapHighlights.some((h) => h.playerId === gameState!.myPlayerId && h.cardIndex === i) ? 'action-highlight' : 'border-white/20'}"
													aria-label="Card {i + 1}"
												>
													<span class="text-xl">🂠</span>
													<span class="text-xs mt-0.5 text-white/80">{i + 1}</span>
												</button>
											{/if}
										{/each}
									</div>
								{/each}
							</div>
						{:else}
							<div class="flex flex-row gap-1">
								{#each cardColumns(player.handSlots) as column, colIndex}
									<div class="flex flex-col gap-1">
										{#each column as occupied, rowIndex}
											{@const i = colIndex * 2 + rowIndex}
											{#if occupied}
												<button
													onclick={() => handleOpponentCardClick(player.id, i)}
													class="w-10 h-14 sm:w-12 sm:h-16 bg-blue-700 rounded border hover:bg-blue-500 transition-all touch-manipulation flex flex-col items-center justify-end pb-1 {swapHighlights.some((h) => h.playerId === player.id && h.cardIndex === i) ? 'action-highlight' : snapPending?.playerId === player.id && snapPending?.cardIndex === i ? 'border-yellow-300 ring-2 ring-yellow-300' : 'border-white/20'}"
													aria-label="Card {i + 1} from {player.name}"
												>
													<span class="text-xs text-white/70">{i + 1}</span>
												</button>
											{:else}
												<div
													class="w-10 h-14 sm:w-12 sm:h-16 rounded border border-white/10 bg-black/10 flex items-end justify-center pb-1"
													aria-label="Empty slot {i + 1} from {player.name}"
												>
													<span class="text-xs text-white/30">{i + 1}</span>
												</div>
											{/if}
										{/each}
									</div>
								{/each}
							</div>
						{/if}
					</div>
				{/each}
			</div>

			<div class="flex flex-col items-center">
				<h3 class="text-sm uppercase tracking-wider text-emerald-100 mb-2">Discard pile</h3>
				<div class="flex items-center gap-4">
					{#if gameState.discardPileTop}
						<CardComponent card={gameState.discardPileTop} />
					{:else}
						<div
							class="w-16 h-24 sm:w-20 sm:h-28 rounded-lg bg-green-700 border-2 border-white/30 flex items-center justify-center text-sm text-white/80"
						>
							Empty
						</div>
					{/if}
					{#if gameState.keeshWindow?.playerId === gameState.myPlayerId && !gameState.keeshCallerId}
						<div class="flex flex-col gap-2">
							<button
								onclick={callKeesh}
								class="px-4 py-2 bg-green-500 hover:bg-green-400 text-black rounded-lg font-bold animate-pulse transition-colors touch-manipulation"
							>
								Keesh?
							</button>
							<button
								onclick={passKeesh}
								class="px-4 py-2 bg-gray-700 hover:bg-gray-600 text-white rounded-lg font-bold transition-colors touch-manipulation"
							>
								Nah
							</button>
						</div>
					{/if}
				</div>
			</div>


			{#if isMyTurn() && !gameState.pendingChoice && !gameState.keeshWindow && !gameState.pendingEndGame}
				{#if gameState.drawnCard}
					<div class="flex flex-col items-center gap-3">
						<p class="text-sm text-emerald-100">You drew:</p>
						<div class="relative">
							<CardComponent card={gameState.drawnCard} />
							<button
								onclick={() => (drawnCardInfo = gameState!.drawnCard)}
								class="absolute -top-2 -right-2 w-6 h-6 bg-blue-500 hover:bg-blue-400 rounded-full text-white text-xs font-bold flex items-center justify-center shadow-lg touch-manipulation"
								aria-label="Card info"
							>
								i
							</button>
						</div>
						{#if gameState.drawnAction}
							<p class="text-xs text-emerald-200">Discard to use the {actionLabel(gameState.drawnAction)} ability, or swap it into your hand</p>
						{/if}
						<div class="flex flex-wrap gap-2 justify-center">
							<button
								onclick={discardDrawn}
								class="px-4 py-2 bg-amber-600 hover:bg-amber-500 rounded-lg font-semibold transition-colors touch-manipulation"
							>
								Discard{gameState.drawnAction ? ' & use ability' : ''}
							</button>
						</div>
						<p class="text-xs text-emerald-200">— or click one of your cards above to swap —</p>
					</div>
				{:else if gameState.status === 'playing'}
					<div class="flex flex-wrap gap-2">
						<button
							onclick={draw}
							disabled={nextTurnCountdown > 0}
							class="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-500 disabled:bg-emerald-900 disabled:text-white/60 rounded-lg font-semibold shadow transition-colors touch-manipulation"
						>
							{nextTurnCountdown > 0 ? `Draw card in ${nextTurnCountdown}…` : 'Draw card'}
						</button>
					</div>
				{/if}
			{:else if gameState.pendingChoice?.playerId === gameState.myPlayerId && gameState.pendingChoice.type === 'peek'}
				<div class="flex flex-col items-center gap-2 bg-black/20 rounded-xl p-4 max-w-md w-full">
					<p class="text-emerald-100 font-semibold">Peek: click one of your cards to look at it</p>
					<button onclick={skipAction} class="px-3 py-1 text-sm bg-gray-600 hover:bg-gray-500 rounded transition-colors touch-manipulation">Skip</button>
				</div>
			{:else if gameState.pendingChoice?.playerId === gameState.myPlayerId && gameState.pendingChoice.type === 'spy'}
				<div class="flex flex-col items-center gap-2 bg-black/20 rounded-xl p-4 max-w-md w-full">
					<p class="text-emerald-100 font-semibold">Spy: click an opponent's card to peek at it</p>
					<button onclick={skipAction} class="px-3 py-1 text-sm bg-gray-600 hover:bg-gray-500 rounded transition-colors touch-manipulation">Skip</button>
				</div>
			{:else if gameState.pendingChoice?.playerId === gameState.myPlayerId && gameState.pendingChoice.type === 'blindSwap'}
				<div class="flex flex-col items-center gap-2 bg-black/20 rounded-xl p-4 max-w-md w-full">
					<p class="text-emerald-100 font-semibold">
						{gameState.pendingChoice.targetPlayerId === null ? 'Blind swap: click an opponent\'s card' : 'Blind swap: now click one of your cards'}
					</p>
					<button onclick={skipAction} class="px-3 py-1 text-sm bg-gray-600 hover:bg-gray-500 rounded transition-colors touch-manipulation">Skip</button>
				</div>
			{:else if gameState.pendingChoice?.playerId === gameState.myPlayerId && gameState.pendingChoice.type === 'lookyLookySwap' && gameState.pendingChoice.targetCardIndex === null}
				<div class="flex flex-col items-center gap-2 bg-black/20 rounded-xl p-4 max-w-md w-full">
					<p class="text-emerald-100 font-semibold">
						Looky-looky: click an opponent's card to reveal
					</p>
					<button onclick={skipAction} class="px-3 py-1 text-sm bg-gray-600 hover:bg-gray-500 rounded transition-colors touch-manipulation">Skip</button>
				</div>
			{:else if gameState.pendingChoice?.playerId === gameState.myPlayerId && gameState.pendingChoice.type === 'lookyLookySwap' && gameState.pendingChoice.targetCardIndex !== null}
				<div class="flex flex-col items-center gap-2 bg-black/20 rounded-xl p-4 max-w-md w-full">
					<p class="text-emerald-100 font-semibold">
						Looky-looky: {gameState.pendingChoice.targetCard ? cardName(gameState.pendingChoice.targetCard) : ''} revealed — tap one of your cards to swap
					</p>
					<button onclick={skipAction} class="px-3 py-1 text-sm bg-gray-600 hover:bg-gray-500 rounded transition-colors touch-manipulation">Skip</button>
				</div>
			{:else if !gameState.pendingChoice}
				<p class="text-emerald-100 text-sm">Wait for your turn — you can still snap!</p>
			{/if}

			{#if gameState.log.length > 0}
				<div class="w-full max-w-md bg-black/20 rounded-lg p-3 text-sm text-emerald-50">
					{#each gameState.log.slice(-5) as entry}
						<div>{entry}</div>
					{/each}
				</div>
			{/if}
		{/if}
	</main>
</div>

{#if peekReveal}
	<div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70" onclick={() => (peekReveal = null)}>
		<div class="flex flex-col items-center gap-4 bg-green-900 rounded-2xl p-8 shadow-2xl" onclick={(e) => e.stopPropagation()}>
			<p class="font-semibold text-lg">Your card #{peekReveal.cardIndex + 1}</p>
			<CardComponent card={peekReveal.card} />
			<p class="text-sm text-emerald-200">Tap anywhere to close</p>
		</div>
	</div>
{/if}

{#if spyResult}
	<div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70" onclick={() => (spyResult = null)}>
		<div class="flex flex-col items-center gap-4 bg-blue-900 rounded-2xl p-8 shadow-2xl" onclick={(e) => e.stopPropagation()}>
			<p class="font-semibold text-lg">Spied on {playerNameById(spyResult.playerId)}'s card #{spyResult.cardIndex + 1}</p>
			<CardComponent card={spyResult.card} />
			<p class="text-sm text-blue-200">Tap anywhere to close</p>
		</div>
	</div>
{/if}

{#if spyNotify}
	<div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70" onclick={() => (spyNotify = null)}>
		<div class="flex flex-col items-center gap-4 bg-blue-900 rounded-2xl p-8 shadow-2xl" onclick={(e) => e.stopPropagation()}>
			<p class="font-semibold text-lg">👀 {spyNotify.spiedBy} looked at your card #{spyNotify.cardIndex + 1}</p>
			<p class="text-sm text-blue-200">Tap anywhere to dismiss</p>
		</div>
	</div>
{/if}

{#if keeshCalledBy}
	<div class="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onclick={() => (keeshCalledBy = null)}>
		<div class="flex flex-col items-center gap-4 bg-amber-900 border-2 border-amber-400 rounded-2xl p-8 shadow-2xl max-w-sm w-full mx-4" onclick={(e) => e.stopPropagation()}>
			<p class="text-4xl">🃏</p>
			{#if keeshCalledAutomatic}
				<p class="font-bold text-2xl text-amber-200 text-center">{keeshCalledBy} has no cards, automatic keesh called!</p>
				<p class="text-sm text-amber-300 text-center">No bonus or penalty — one final round remains before the game ends.</p>
			{:else}
				<p class="font-bold text-2xl text-amber-200 text-center">{keeshCalledBy} called Keesh!</p>
				<p class="text-sm text-amber-300 text-center">One round left — everyone plays until it gets back to {keeshCalledBy}</p>
			{/if}
			<button
				onclick={() => (keeshCalledBy = null)}
				class="mt-2 px-5 py-2 bg-amber-600 hover:bg-amber-500 rounded-lg font-semibold transition-colors touch-manipulation"
			>
				Got it
			</button>
		</div>
	</div>
{/if}

{#if swapNotify}
	<div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70">
		<div class="flex flex-col items-center gap-4 bg-purple-900 rounded-2xl p-8 shadow-2xl max-w-xs w-full mx-4">
			<p class="font-semibold text-lg text-center">🔄 {swapNotify.swappedBy} swapped your card #{swapNotify.cardIndex + 1}</p>
			<button
				onclick={() => (swapNotify = null)}
				class="px-5 py-2 bg-purple-600 hover:bg-purple-500 rounded-lg font-semibold transition-colors touch-manipulation"
			>
				OK
			</button>
		</div>
	</div>
{/if}

{#if drawnCardInfo}
	<div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70" onclick={() => (drawnCardInfo = null)}>
		<div class="flex flex-col items-center gap-4 bg-slate-800 rounded-2xl p-8 shadow-2xl max-w-sm w-full mx-4" onclick={(e) => e.stopPropagation()}>
			<p class="font-semibold text-lg">{cardName(drawnCardInfo)}</p>
			<CardComponent card={drawnCardInfo} />
			<p class="text-sm text-slate-200">Worth <strong>{cardPoints(drawnCardInfo)} points</strong> in your hand</p>
			<p class="text-sm text-slate-300 text-center">{cardAbilityText(drawnCardInfo)}</p>
			<p class="text-sm text-slate-400">Tap anywhere to close</p>
		</div>
	</div>
{/if}

{#if confirmKeesh}
	<div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70" onclick={() => (confirmKeesh = false)}>
		<div class="flex flex-col items-center gap-4 bg-slate-800 rounded-2xl p-8 shadow-2xl max-w-sm w-full mx-4" onclick={(e) => e.stopPropagation()}>
			<p class="font-semibold text-lg text-center">Call Keesh?</p>
			<p class="text-sm text-slate-300 text-center">This will start the final round. Make sure your hand is low!</p>
			<div class="flex gap-3 w-full">
				<button
					onclick={() => (confirmKeesh = false)}
					class="flex-1 py-2 bg-slate-600 hover:bg-slate-500 rounded-lg font-semibold transition-colors touch-manipulation"
				>
					Cancel
				</button>
				<button
					onclick={callKeeshConfirmed}
					class="flex-1 py-2 bg-green-600 hover:bg-green-500 rounded-lg font-bold transition-colors touch-manipulation"
				>
					Yes, Keesh!
				</button>
			</div>
		</div>
	</div>
{/if}

{#if snapPenaltyNotify}
	<div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 pointer-events-none">
		<div class="flex flex-col items-center gap-3 bg-red-900 border-2 border-red-400 rounded-2xl p-6 shadow-2xl max-w-xs w-full mx-4">
			<p class="font-bold text-lg text-red-200 text-center">❌ Wrong snap!</p>
			<p class="text-sm text-red-100 text-center">{snapPenaltyNotify.snapper} tried {snapPenaltyNotify.targetName}'s slot {snapPenaltyNotify.cardIndex + 1}</p>
			<CardComponent card={snapPenaltyNotify.card} />
		</div>
	</div>
{/if}

{#if confirmRemovePlayerId}
	<div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70" onclick={() => (confirmRemovePlayerId = null)}>
		<div class="flex flex-col items-center gap-4 bg-slate-800 rounded-2xl p-8 shadow-2xl max-w-sm w-full mx-4" onclick={(e) => e.stopPropagation()}>
			<p class="font-semibold text-lg text-center">
				Remove {playerNameById(confirmRemovePlayerId)}?
			</p>
			<p class="text-sm text-slate-300 text-center">
				They will be removed from the game and their hand discarded.
			</p>
			<div class="flex gap-3 w-full">
				<button
					onclick={() => (confirmRemovePlayerId = null)}
					class="flex-1 py-2 bg-slate-600 hover:bg-slate-500 rounded-lg font-semibold transition-colors touch-manipulation"
				>
					Cancel
				</button>
				<button
					onclick={() => {
						if (confirmRemovePlayerId) removePlayer(confirmRemovePlayerId);
						confirmRemovePlayerId = null;
					}}
					class="flex-1 py-2 bg-red-600 hover:bg-red-500 rounded-lg font-semibold transition-colors touch-manipulation"
				>
					Remove
				</button>
			</div>
		</div>
	</div>
{/if}

{#if chatOpen}
	<div class="fixed inset-0 z-40 flex flex-col justify-end bg-black/50" onclick={() => (chatOpen = false)}>
		<div
			class="flex flex-col h-[70vh] max-h-[500px] bg-slate-800 rounded-t-2xl shadow-2xl mx-2 sm:mx-auto sm:w-full sm:max-w-md"
			onclick={(e) => e.stopPropagation()}
		>
			<div class="flex items-center justify-between p-3 border-b border-white/10">
				<h3 class="font-semibold text-emerald-100">Chat</h3>
				<button
					onclick={() => (chatOpen = false)}
					class="p-1 text-emerald-200 hover:text-white transition-colors touch-manipulation"
					aria-label="Close chat"
				>
					<svg xmlns="http://www.w3.org/2000/svg" class="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
						<path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
					</svg>
				</button>
			</div>
			<div class="flex-1 overflow-y-auto p-3 space-y-2">
				{#if gameState && gameState.chat.length > 0}
					{#each gameState.chat as message}
						<div class="flex flex-col {message.playerId === gameState.myPlayerId ? 'items-end' : 'items-start'}">
							<span class="text-xs text-emerald-300 px-1">{message.name}</span>
							<span class="text-sm bg-black/20 text-white px-3 py-1.5 rounded-lg max-w-[80%]">
								{message.text}
							</span>
						</div>
					{/each}
				{:else}
					<p class="text-sm text-emerald-200/60 text-center mt-4">No messages yet</p>
				{/if}
			</div>
			<div class="p-3 border-t border-white/10">
				<form
					class="flex gap-2"
					onsubmit={(e) => {
						e.preventDefault();
						sendChat();
					}}
				>
					<input
						bind:value={chatInput}
						placeholder="Type a message..."
						maxlength="200"
						class="flex-1 px-3 py-2 rounded-lg bg-black/20 border border-white/20 text-white placeholder-white/40 focus:outline-none focus:ring-2 focus:ring-emerald-400"
					/>
					<button
						type="submit"
						disabled={!chatInput.trim()}
						class="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:bg-emerald-600/40 disabled:text-white/40 rounded-lg font-semibold transition-colors touch-manipulation"
					>
						Send
					</button>
				</form>
			</div>
		</div>
	</div>
{/if}

<style>
	/* Marks the card(s) involved in the latest peek, spy or swap. */
	:global(.action-highlight) {
		position: relative;
		z-index: 10;
		border-color: #fbbf24 !important;
		animation: action-pulse 0.8s ease-in-out 5;
		transform: translateY(-6px) scale(1.12);
		box-shadow:
			0 0 0 4px #fbbf24,
			0 0 18px 6px rgba(251, 191, 36, 0.8);
	}

	@keyframes action-pulse {
		0%,
		100% {
			box-shadow:
				0 0 0 4px #fbbf24,
				0 0 18px 6px rgba(251, 191, 36, 0.8);
		}
		50% {
			box-shadow:
				0 0 0 6px #fde68a,
				0 0 28px 12px rgba(251, 191, 36, 1);
		}
	}

	/* Gold border rather than a ring, which marks whose turn it is */
	.top-donor {
		border: 2px solid #fbbf24;
	}

	.donor-crown {
		position: absolute;
		top: -1.1rem;
		left: -0.6rem;
		font-size: 1.6rem;
		line-height: 1;
		transform: rotate(-20deg);
	}

	.donor-sparkle {
		position: absolute;
		font-size: 1rem;
		line-height: 1;
		animation: donor-twinkle 2.1s ease-in-out infinite;
	}

	@keyframes donor-twinkle {
		0%,
		100% {
			opacity: 0.15;
			transform: scale(0.6);
		}
		50% {
			opacity: 1;
			transform: scale(1.15);
		}
	}

	@media (prefers-reduced-motion: reduce) {
		:global(.action-highlight),
		.donor-sparkle {
			animation: none;
		}
	}
</style>
