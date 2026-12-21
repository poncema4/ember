"""A tiny GPT (decoder-only transformer), the same basic design as Qwen or Claude, just very small.

How it reads text, step by step:
1. Embeddings: each token id becomes a vector of numbers, plus a vector for its position.
2. Transformer blocks (repeated n_layer times), each with two parts:
   - Self-attention: every position looks back at earlier positions and decides which
     ones matter ("causal": it can never peek at the future, because the job is to
     predict the next token).
   - MLP: a small feed-forward network that processes what attention gathered.
   Both parts add their result back onto the input ("residual connection"), and
   LayerNorm keeps the numbers in a stable range.
3. Output head: turns the final vector at each position into one score ("logit") per
   vocabulary token = how likely each token is to come next.
Training nudges all the weights so the real next token gets a higher score.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import torch
import torch.nn as nn
from torch.nn import functional as F


@dataclass
class GPTConfig:
    vocab_size: int = 65
    block_size: int = 128   # how many tokens of context the model can see at once
    n_layer: int = 4        # number of transformer blocks
    n_head: int = 4         # attention heads per block (look for different patterns in parallel)
    n_embd: int = 128       # size of each token's vector
    dropout: float = 0.1    # randomly zeroes some values during training, to reduce overfitting


class CausalSelfAttention(nn.Module):
    def __init__(self, cfg: GPTConfig):
        super().__init__()
        if cfg.n_embd % cfg.n_head != 0:
            raise ValueError("n_embd must be divisible by n_head")
        self.n_head = cfg.n_head
        self.qkv = nn.Linear(cfg.n_embd, 3 * cfg.n_embd)  # queries, keys, values in one go
        self.proj = nn.Linear(cfg.n_embd, cfg.n_embd)
        self.drop = nn.Dropout(cfg.dropout)
        self.dropout = cfg.dropout

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        B, T, C = x.shape  # batch, time (positions), channels (vector size)
        q, k, v = self.qkv(x).split(C, dim=2)
        # split each vector into n_head smaller heads: (B, n_head, T, head_size)
        q = q.view(B, T, self.n_head, C // self.n_head).transpose(1, 2)
        k = k.view(B, T, self.n_head, C // self.n_head).transpose(1, 2)
        v = v.view(B, T, self.n_head, C // self.n_head).transpose(1, 2)
        # attention: compare each query with every earlier key, softmax, mix the values.
        # is_causal=True applies the "no peeking at the future" mask.
        y = F.scaled_dot_product_attention(
            q, k, v, dropout_p=self.dropout if self.training else 0.0, is_causal=True
        )
        y = y.transpose(1, 2).contiguous().view(B, T, C)  # glue the heads back together
        return self.drop(self.proj(y))


class MLP(nn.Module):
    def __init__(self, cfg: GPTConfig):
        super().__init__()
        self.net = nn.Sequential(
            nn.Linear(cfg.n_embd, 4 * cfg.n_embd),
            nn.GELU(),
            nn.Linear(4 * cfg.n_embd, cfg.n_embd),
            nn.Dropout(cfg.dropout),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.net(x)


class Block(nn.Module):
    def __init__(self, cfg: GPTConfig):
        super().__init__()
        self.ln1 = nn.LayerNorm(cfg.n_embd)
        self.attn = CausalSelfAttention(cfg)
        self.ln2 = nn.LayerNorm(cfg.n_embd)
        self.mlp = MLP(cfg)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        x = x + self.attn(self.ln1(x))  # residual: add what attention found
        x = x + self.mlp(self.ln2(x))   # residual: add what the MLP computed
        return x


class GPT(nn.Module):
    def __init__(self, cfg: GPTConfig):
        super().__init__()
        self.cfg = cfg
        self.tok_emb = nn.Embedding(cfg.vocab_size, cfg.n_embd)
        self.pos_emb = nn.Embedding(cfg.block_size, cfg.n_embd)
        self.drop = nn.Dropout(cfg.dropout)
        self.blocks = nn.ModuleList([Block(cfg) for _ in range(cfg.n_layer)])
        self.ln_f = nn.LayerNorm(cfg.n_embd)
        self.head = nn.Linear(cfg.n_embd, cfg.vocab_size, bias=False)
        self.head.weight = self.tok_emb.weight  # weight tying: same table to read and write tokens
        self.apply(self._init_weights)

    @staticmethod
    def _init_weights(module: nn.Module) -> None:
        if isinstance(module, nn.Linear):
            nn.init.normal_(module.weight, mean=0.0, std=0.02)
            if module.bias is not None:
                nn.init.zeros_(module.bias)
        elif isinstance(module, nn.Embedding):
            nn.init.normal_(module.weight, mean=0.0, std=0.02)

    def num_params(self) -> int:
        return sum(p.numel() for p in self.parameters())

    def forward(self, idx: torch.Tensor, targets: torch.Tensor | None = None):
        B, T = idx.shape
        if T > self.cfg.block_size:
            raise ValueError(f"sequence length {T} is longer than block_size {self.cfg.block_size}")
        pos = torch.arange(T, device=idx.device)
        x = self.drop(self.tok_emb(idx) + self.pos_emb(pos))
        for block in self.blocks:
            x = block(x)
        logits = self.head(self.ln_f(x))  # (B, T, vocab_size)
        loss = None
        if targets is not None:
            # cross-entropy: how surprised the model is by the real next token (lower = better)
            loss = F.cross_entropy(logits.view(-1, logits.size(-1)), targets.view(-1))
        return logits, loss

    @torch.no_grad()
    def generate(self, idx: torch.Tensor, max_new_tokens: int, temperature: float = 1.0,
                 top_k: int | None = None) -> torch.Tensor:
        """Write new tokens one at a time, each time feeding the text so far back in."""
        if temperature <= 0:
            raise ValueError("temperature must be > 0")
        for _ in range(max_new_tokens):
            idx_cond = idx[:, -self.cfg.block_size:]  # only the last block_size tokens fit
            logits, _ = self(idx_cond)
            logits = logits[:, -1, :] / temperature  # scores for the NEXT token only
            if top_k is not None:
                k = min(top_k, logits.size(-1))
                kth = torch.topk(logits, k).values[:, [-1]]
                logits = logits.masked_fill(logits < kth, float("-inf"))  # keep the k best
            probs = F.softmax(logits, dim=-1)
            next_id = torch.multinomial(probs, num_samples=1)  # pick one, by probability
            idx = torch.cat((idx, next_id), dim=1)
        return idx


def estimate_random_loss(vocab_size: int) -> float:
    """Loss of a model that guesses uniformly at random: a useful 'before training' baseline."""
    return math.log(vocab_size)
