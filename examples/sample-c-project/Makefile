CC=gcc
CFLAGS=-Wall -O0 -c

all: stats.o math2.o

stats.o: src/stats.c
	$(CC) $(CFLAGS) -o $@ $<

math2.o: src/math2.c
	$(CC) $(CFLAGS) -o $@ $<

clean:
	rm -f *.o
